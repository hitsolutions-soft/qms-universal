using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Services;

namespace HitzQMS.Updater.Core.Mocks;

public sealed record MockRegisteredInstallation(
    string InstallationId,
    string CredentialSha256,
    string Channel = "stable",
    string RolloutCohort = "stable",
    int RolloutBucket = 50,
    bool IsRevoked = false,
    bool HoldUpdates = false,
    string? HoldReason = null);

public sealed record MockPublishedReleaseRecord(
    string ReleaseVersion,
    string Channel,
    string RolloutStage,
    int RolloutPercentage,
    string SigningKeyId,
    string ApprovedBy,
    DateTimeOffset PublishedAtUtc);

/// <summary>
/// Configurable in-memory mock HTTP control plane & private Storage server for development and tests.
/// Mirrors the M2 Supabase schema (hashed per-installation credentials, staged rollout, short-lived grants,
/// expired download URLs, 503 unavailability, and restricted release publisher endpoint) while strictly
/// blocking accidental production Supabase connections.
/// </summary>
public sealed class MockUpdateServerState
{
    public bool SimulateOffline { get; set; }
    public bool SimulateServiceUnavailable { get; set; }
    public bool AuthorizeUpdates { get; set; } = true;
    public string? AuthorizationDenialCode { get; set; }
    public string? AuthorizationDenialReason { get; set; }
    public string? RequiredBearerToken { get; set; }

    /// <summary>
    /// Optional multi-installation registry (InstallationId -> hashed credential + rollout cohort).
    /// When populated, authenticates each branch independently by SHA-256 hash and rollout eligibility.
    /// </summary>
    public ConcurrentDictionary<string, MockRegisteredInstallation> RegisteredInstallations { get; } = new(StringComparer.Ordinal);

    /// <summary>
    /// Optional restricted CI/CD publisher registry (PublisherId -> SHA-256 hash of publisher token).
    /// </summary>
    public ConcurrentDictionary<string, string> RegisteredPublishers { get; } = new(StringComparer.Ordinal);

    public string CurrentRolloutStage { get; set; } = "stable";
    public int CurrentRolloutPercentage { get; set; } = 100;

    public byte[]? LatestManifestRawBytes { get; set; }
    public byte[]? LatestManifestSignatureBytes { get; set; }
    public string LatestManifestKeyId { get; set; } = "release-key-2026-v1";

    public byte[]? ArtifactBytes { get; set; }
    public int? TruncateDownloadAfterBytes { get; set; }
    public bool ThrowIoErrorMidDownload { get; set; }
    public DateTimeOffset? SignedUrlExpiresAtOverride { get; set; }
    public bool SimulateExpiredDownloadUrlOnStorage { get; set; }

    public HttpStatusCode? PublishFailureStatusCode { get; set; }
    public ConcurrentQueue<MockPublishedReleaseRecord> PublishedReleases { get; } = new();
    public ConcurrentQueue<UpdateStatusReport> ReceivedStatusReports { get; } = new();

    public void RegisterInstallation(
        string installationId,
        string rawUpdateToken,
        string channel = "stable",
        string rolloutCohort = "stable",
        int rolloutBucket = 50,
        bool isRevoked = false,
        bool holdUpdates = false,
        string? holdReason = null)
    {
        var hash = ComputeSha256Hex(rawUpdateToken);
        // Enforce unique per-installation credential hash (no shared credentials across branches).
        if (RegisteredInstallations.Values.Any(i =>
                !string.Equals(i.InstallationId, installationId, StringComparison.Ordinal) &&
                string.Equals(i.CredentialSha256, hash, StringComparison.OrdinalIgnoreCase)))
        {
            throw new InvalidOperationException("SHARED_CREDENTIAL_FORBIDDEN: Each installation must use a unique updater credential.");
        }

        RegisteredInstallations[installationId] = new MockRegisteredInstallation(
            installationId, hash, channel, rolloutCohort, rolloutBucket, isRevoked, holdUpdates, holdReason);
    }

    public void RegisterPublisher(string publisherId, string rawPublisherToken)
    {
        RegisteredPublishers[publisherId] = ComputeSha256Hex(rawPublisherToken);
    }

    public static string ComputeSha256Hex(string input) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(input))).ToLowerInvariant();
}

/// <summary>
/// Mock HttpMessageHandler simulating Supabase Edge Functions + private Storage bucket 'qms-universal-releases'.
/// </summary>
public sealed class MockUpdateHttpMessageHandler : HttpMessageHandler
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNameCaseInsensitive = true };
    private readonly MockUpdateServerState _state;

    public MockUpdateHttpMessageHandler(MockUpdateServerState state)
    {
        _state = state;
    }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (_state.SimulateOffline)
        {
            throw new HttpRequestException("Simulated offline environment: no internet connection.");
        }

        var uri = request.RequestUri ?? throw new InvalidOperationException("Request URI missing.");

        // Safety guard: never allow mock handler to target a real production Supabase host.
        if (uri.Host.EndsWith(".supabase.co", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("M1/M2 mock safety guard: refusing connection to production Supabase host.");
        }

        if (_state.SimulateServiceUnavailable)
        {
            return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
            {
                Content = new StringContent("""{"error":"SUPABASE_UNAVAILABLE"}""", Encoding.UTF8, "application/json")
            };
        }

        // Restricted release publishing API (separate publisher auth).
        if (uri.AbsolutePath.EndsWith("/functions/v1/updater-publish-release", StringComparison.OrdinalIgnoreCase))
        {
            return await HandlePublishReleaseAsync(request, cancellationToken).ConfigureAwait(false);
        }

        MockRegisteredInstallation? registeredInstallation = null;
        if (uri.AbsolutePath.Contains("/functions/v1/", StringComparison.OrdinalIgnoreCase))
        {
            var (authorized, statusCode, inst) = AuthenticateInstallation(request);
            if (!authorized)
            {
                return new HttpResponseMessage(statusCode);
            }

            registeredInstallation = inst;
        }

        if (uri.AbsolutePath.EndsWith("/functions/v1/updater-manifest", StringComparison.OrdinalIgnoreCase))
        {
            if (_state.LatestManifestRawBytes is null)
            {
                return new HttpResponseMessage(HttpStatusCode.NotFound);
            }

            var resp = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(_state.LatestManifestRawBytes)
            };
            resp.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
            if (_state.LatestManifestSignatureBytes is not null)
            {
                resp.Headers.TryAddWithoutValidation(
                    HttpUpdateManifestClient.SignatureHeaderName,
                    Convert.ToBase64String(_state.LatestManifestSignatureBytes));
            }
            resp.Headers.TryAddWithoutValidation(HttpUpdateManifestClient.KeyIdHeaderName, _state.LatestManifestKeyId);
            return resp;
        }

        if (uri.AbsolutePath.EndsWith("/functions/v1/updater-authorize", StringComparison.OrdinalIgnoreCase))
        {
            if (registeredInstallation is not null)
            {
                if (registeredInstallation.HoldUpdates)
                {
                    return JsonResponse(new InstallationAuthorizationResult(
                        false, null, null, "BRANCH_ROLLOUT_HOLD",
                        registeredInstallation.HoldReason ?? "Branch updates are held."));
                }

                if (!IsEligibleForRollout(registeredInstallation, _state.CurrentRolloutStage, _state.CurrentRolloutPercentage))
                {
                    return JsonResponse(new InstallationAuthorizationResult(
                        false, null, null, "ROLLOUT_STAGE_NOT_ELIGIBLE",
                        $"Installation cohort '{registeredInstallation.RolloutCohort}' not eligible for stage '{_state.CurrentRolloutStage}'."));
                }
            }

            var result = _state.AuthorizeUpdates
                ? new InstallationAuthorizationResult(
                    true,
                    $"grant-{Guid.NewGuid():N}",
                    DateTimeOffset.UtcNow.AddMinutes(10),
                    null,
                    null)
                : new InstallationAuthorizationResult(
                    false,
                    null,
                    null,
                    _state.AuthorizationDenialCode ?? "INSTALLATION_NOT_AUTHORIZED",
                    _state.AuthorizationDenialReason ?? "Mock control plane denied update authorization.");

            return JsonResponse(result);
        }

        if (uri.AbsolutePath.EndsWith("/functions/v1/updater-signed-url", StringComparison.OrdinalIgnoreCase))
        {
            var expiresAt = _state.SignedUrlExpiresAtOverride ?? DateTimeOffset.UtcNow.AddMinutes(5);
            var signedUri = new Uri($"https://mock-storage.hitzqms.invalid/storage/v1/object/sign/qms-universal-releases/package.exe?token=mock-short-lived-{Guid.NewGuid():N}");
            var result = new SignedDownloadUrlResult(
                true,
                signedUri,
                expiresAt,
                null,
                null);
            return JsonResponse(result);
        }

        if (uri.AbsolutePath.EndsWith("/functions/v1/updater-status", StringComparison.OrdinalIgnoreCase))
        {
            if (request.Content is not null)
            {
                var body = await request.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
                var report = JsonSerializer.Deserialize<UpdateStatusReport>(body, JsonOptions);
                if (report is not null)
                {
                    _state.ReceivedStatusReports.Enqueue(report);
                }
            }

            return new HttpResponseMessage(HttpStatusCode.Accepted);
        }

        if (uri.AbsolutePath.Contains("/storage/v1/object/sign/", StringComparison.OrdinalIgnoreCase))
        {
            if (_state.SimulateExpiredDownloadUrlOnStorage)
            {
                return new HttpResponseMessage(HttpStatusCode.Forbidden)
                {
                    Content = new StringContent("""{"error":"Signature expired"}""", Encoding.UTF8, "application/json")
                };
            }

            if (_state.ArtifactBytes is null)
            {
                return new HttpResponseMessage(HttpStatusCode.NotFound);
            }

            if (_state.ThrowIoErrorMidDownload)
            {
                var partialLen = _state.TruncateDownloadAfterBytes ?? Math.Max(1, _state.ArtifactBytes.Length / 2);
                var stream = new InterruptingReadStream(_state.ArtifactBytes, partialLen);
                var resp = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StreamContent(stream)
                };
                resp.Content.Headers.ContentLength = _state.ArtifactBytes.Length;
                return resp;
            }

            if (_state.TruncateDownloadAfterBytes is int truncateAt && truncateAt < _state.ArtifactBytes.Length)
            {
                var truncated = _state.ArtifactBytes[..truncateAt];
                var resp = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(truncated)
                };
                resp.Content.Headers.ContentLength = null;
                return resp;
            }

            var fullResp = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(_state.ArtifactBytes)
            };
            fullResp.Content.Headers.ContentLength = _state.ArtifactBytes.Length;
            return fullResp;
        }

        return new HttpResponseMessage(HttpStatusCode.NotFound);
    }

    private async Task<HttpResponseMessage> HandlePublishReleaseAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (_state.PublishFailureStatusCode is HttpStatusCode failCode)
        {
            return new HttpResponseMessage(failCode)
            {
                Content = new StringContent("""{"error":"PUBLISH_FAILED"}""", Encoding.UTF8, "application/json")
            };
        }

        var token = request.Headers.Authorization is { Scheme: "Bearer" } auth ? auth.Parameter : null;
        var publisherId = request.Headers.TryGetValues("X-HitzQMS-Publisher-Id", out var ids) ? ids.FirstOrDefault() : null;

        if (string.IsNullOrWhiteSpace(token) || string.IsNullOrWhiteSpace(publisherId) ||
            !_state.RegisteredPublishers.TryGetValue(publisherId, out var expectedHash))
        {
            return new HttpResponseMessage(HttpStatusCode.Forbidden);
        }

        var presentedHash = MockUpdateServerState.ComputeSha256Hex(token);
        if (!CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(presentedHash), Encoding.ASCII.GetBytes(expectedHash)))
        {
            return new HttpResponseMessage(HttpStatusCode.Forbidden);
        }

        var body = request.Content is not null
            ? await request.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false)
            : string.Empty;

        using var doc = JsonDocument.Parse(body);
        var root = doc.RootElement;
        var manifestRaw = root.GetProperty("manifestRawJson").GetString()!;
        var sigB64 = root.GetProperty("manifestSignatureBase64").GetString()!;
        var keyId = root.GetProperty("signingKeyId").GetString()!;
        var stage = root.GetProperty("rolloutStage").GetString()!;
        var pct = root.GetProperty("rolloutPercentage").GetInt32();
        var approvedBy = root.TryGetProperty("approvedBy", out var ab) ? ab.GetString() ?? publisherId : publisherId;

        using var manifestDoc = JsonDocument.Parse(manifestRaw);
        var version = manifestDoc.RootElement.GetProperty("releaseVersion").GetString()!;
        var channel = manifestDoc.RootElement.GetProperty("releaseChannel").GetString()!;

        _state.LatestManifestRawBytes = Encoding.UTF8.GetBytes(manifestRaw);
        _state.LatestManifestSignatureBytes = Convert.FromBase64String(sigB64);
        _state.LatestManifestKeyId = keyId;
        _state.CurrentRolloutStage = stage;
        _state.CurrentRolloutPercentage = pct;

        _state.PublishedReleases.Enqueue(new MockPublishedReleaseRecord(
            version, channel, stage, pct, keyId, approvedBy, DateTimeOffset.UtcNow));

        return new HttpResponseMessage(HttpStatusCode.Created)
        {
            Content = new StringContent(
                JsonSerializer.Serialize(new
                {
                    published = true,
                    releaseVersion = version,
                    releaseChannel = channel,
                    rolloutStage = stage,
                    rolloutPercentage = pct
                }),
                Encoding.UTF8,
                "application/json")
        };
    }

    private (bool Authorized, HttpStatusCode FailureCode, MockRegisteredInstallation? Installation) AuthenticateInstallation(HttpRequestMessage request)
    {
        var token = request.Headers.Authorization is { Scheme: "Bearer" } auth ? auth.Parameter : null;
        var instId = request.Headers.TryGetValues(HttpUpdateManifestClient.InstallationIdHeaderName, out var vals)
            ? vals.FirstOrDefault()
            : null;

        if (string.IsNullOrWhiteSpace(token))
        {
            return (false, HttpStatusCode.Unauthorized, null);
        }

        if (_state.RegisteredInstallations.Count > 0)
        {
            if (string.IsNullOrWhiteSpace(instId) || !_state.RegisteredInstallations.TryGetValue(instId, out var inst))
            {
                return (false, HttpStatusCode.Unauthorized, null);
            }

            var presentedHash = MockUpdateServerState.ComputeSha256Hex(token);
            if (!CryptographicOperations.FixedTimeEquals(
                    Encoding.ASCII.GetBytes(presentedHash),
                    Encoding.ASCII.GetBytes(inst.CredentialSha256)))
            {
                return (false, HttpStatusCode.Unauthorized, null);
            }

            if (inst.IsRevoked)
            {
                return (false, HttpStatusCode.Forbidden, null);
            }

            return (true, HttpStatusCode.OK, inst);
        }

        if (string.IsNullOrWhiteSpace(_state.RequiredBearerToken))
        {
            return (true, HttpStatusCode.OK, null);
        }

        var ok = string.Equals(token, _state.RequiredBearerToken, StringComparison.Ordinal);
        return (ok, ok ? HttpStatusCode.OK : HttpStatusCode.Unauthorized, null);
    }

    private static bool IsEligibleForRollout(MockRegisteredInstallation installation, string rolloutStage, int rolloutPercentage)
    {
        return rolloutStage switch
        {
            "halted" or "draft" => false,
            "pilot" => string.Equals(installation.RolloutCohort, "pilot", StringComparison.OrdinalIgnoreCase),
            "limited" => string.Equals(installation.RolloutCohort, "pilot", StringComparison.OrdinalIgnoreCase) ||
                         installation.RolloutBucket < rolloutPercentage,
            "stable" => rolloutPercentage >= 100 || installation.RolloutBucket < rolloutPercentage,
            _ => false
        };
    }

    private static HttpResponseMessage JsonResponse<T>(T payload)
    {
        var json = JsonSerializer.Serialize(payload);
        return new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json")
        };
    }

    private sealed class InterruptingReadStream : Stream
    {
        private readonly byte[] _source;
        private readonly int _failAfterBytes;
        private int _position;

        public InterruptingReadStream(byte[] source, int failAfterBytes)
        {
            _source = source;
            _failAfterBytes = Math.Min(failAfterBytes, source.Length);
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => _source.Length;
        public override long Position { get => _position; set => throw new NotSupportedException(); }
        public override void Flush() { }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (_position >= _failAfterBytes)
            {
                throw new IOException("Simulated connection reset mid-download.");
            }

            var toCopy = Math.Min(count, _failAfterBytes - _position);
            Buffer.BlockCopy(_source, _position, buffer, offset, toCopy);
            _position += toCopy;
            return toCopy;
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (_position >= _failAfterBytes)
            {
                throw new IOException("Simulated connection reset mid-download.");
            }

            var toCopy = Math.Min(buffer.Length, _failAfterBytes - _position);
            _source.AsMemory(_position, toCopy).CopyTo(buffer);
            _position += toCopy;
            return ValueTask.FromResult(toCopy);
        }

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
