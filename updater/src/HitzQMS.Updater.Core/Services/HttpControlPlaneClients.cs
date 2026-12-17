using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

public sealed class UpdaterControlPlaneException : Exception
{
    public HttpStatusCode StatusCode { get; }
    public string ErrorCode { get; }

    public UpdaterControlPlaneException(HttpStatusCode statusCode, string errorCode, string message)
        : base(message)
    {
        StatusCode = statusCode;
        ErrorCode = errorCode;
    }
}

/// <summary>
/// HTTP client implementations of the updater control-plane interfaces.
/// Uses MockUpdateHttpMessageHandler in development/tests and HTTPS Edge Functions in production.
/// </summary>
public sealed class HttpUpdateManifestClient : IUpdateManifestClient
{
    public const string SignatureHeaderName = "X-HitzQMS-Manifest-Signature";
    public const string KeyIdHeaderName = "X-HitzQMS-Manifest-Key-Id";
    public const string InstallationIdHeaderName = "X-HitzQMS-Installation-Id";

    private readonly HttpClient _httpClient;
    private readonly IOptions<UpdaterOptions> _options;

    public HttpUpdateManifestClient(HttpClient httpClient, IOptions<UpdaterOptions> options)
    {
        _httpClient = httpClient;
        _options = options;
    }

    public async Task<SignedManifestEnvelope> FetchLatestManifestAsync(
        string productId,
        string channel,
        UpdaterCredential credential,
        CancellationToken cancellationToken)
    {
        var baseUri = new Uri(_options.Value.UpdateApiBaseUrl.TrimEnd('/') + "/");
        var endpoint = new Uri(baseUri, $"functions/v1/updater-manifest?productId={Uri.EscapeDataString(productId)}&channel={Uri.EscapeDataString(channel)}");

        using var request = new HttpRequestMessage(HttpMethod.Get, endpoint);
        ApplyAuthHeaders(request, credential);

        using var response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseContentRead, cancellationToken).ConfigureAwait(false);
        ThrowIfControlPlaneError(response, "manifest");

        // Read EXACT raw bytes for detached Ed25519 signature verification prior to JSON deserialization.
        var rawManifestBytes = await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);

        var sigBase64 = response.Headers.TryGetValues(SignatureHeaderName, out var sigValues)
            ? sigValues.FirstOrDefault() ?? string.Empty
            : string.Empty;

        var keyId = response.Headers.TryGetValues(KeyIdHeaderName, out var keyValues)
            ? keyValues.FirstOrDefault() ?? string.Empty
            : string.Empty;

        byte[] signatureBytes;
        try
        {
            signatureBytes = string.IsNullOrWhiteSpace(sigBase64) ? [] : Convert.FromBase64String(sigBase64.Trim());
        }
        catch (FormatException)
        {
            signatureBytes = [];
        }

        return new SignedManifestEnvelope(rawManifestBytes, signatureBytes, keyId, endpoint.ToString());
    }

    internal static void ApplyAuthHeaders(HttpRequestMessage request, UpdaterCredential credential)
    {
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential.UpdateToken);
        request.Headers.TryAddWithoutValidation(InstallationIdHeaderName, credential.InstallationId);
    }

    internal static void ThrowIfControlPlaneError(HttpResponseMessage response, string operation)
    {
        if (response.IsSuccessStatusCode)
        {
            return;
        }

        if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
        {
            throw new UpdaterControlPlaneException(
                response.StatusCode,
                "INVALID_INSTALLATION_CREDENTIAL",
                $"Control plane rejected updater credentials during {operation} (HTTP {(int)response.StatusCode}).");
        }

        if (response.StatusCode is HttpStatusCode.BadGateway or HttpStatusCode.ServiceUnavailable or HttpStatusCode.GatewayTimeout)
        {
            throw new UpdaterControlPlaneException(
                response.StatusCode,
                "SUPABASE_UNAVAILABLE",
                $"Update control plane is temporarily unavailable during {operation} (HTTP {(int)response.StatusCode}).");
        }

        response.EnsureSuccessStatusCode();
    }
}

public sealed class HttpInstallationAuthorizationClient : IInstallationAuthorizationClient
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNameCaseInsensitive = true };

    private readonly HttpClient _httpClient;
    private readonly IOptions<UpdaterOptions> _options;

    public HttpInstallationAuthorizationClient(HttpClient httpClient, IOptions<UpdaterOptions> options)
    {
        _httpClient = httpClient;
        _options = options;
    }

    public async Task<InstallationAuthorizationResult> AuthorizeInstallationAsync(
        InstallationAuthorizationRequest authRequest,
        UpdaterCredential credential,
        CancellationToken cancellationToken)
    {
        var baseUri = new Uri(_options.Value.UpdateApiBaseUrl.TrimEnd('/') + "/");
        var endpoint = new Uri(baseUri, "functions/v1/updater-authorize");

        using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
            Content = JsonContent.Create(authRequest)
        };
        HttpUpdateManifestClient.ApplyAuthHeaders(request, credential);

        using var response = await _httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);
        if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
        {
            throw new UpdaterControlPlaneException(
                response.StatusCode,
                "INVALID_INSTALLATION_CREDENTIAL",
                $"Update authorization rejected installation credentials (HTTP {(int)response.StatusCode}).");
        }

        HttpUpdateManifestClient.ThrowIfControlPlaneError(response, "authorize");
        var result = await response.Content.ReadFromJsonAsync<InstallationAuthorizationResult>(JsonOptions, cancellationToken).ConfigureAwait(false);
        return result ?? new InstallationAuthorizationResult(false, null, null, "AUTH_EMPTY_RESPONSE", "Empty authorization response.");
    }
}

public sealed class HttpSignedDownloadUrlClient : ISignedDownloadUrlClient
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNameCaseInsensitive = true };

    private readonly HttpClient _httpClient;
    private readonly IOptions<UpdaterOptions> _options;

    public HttpSignedDownloadUrlClient(HttpClient httpClient, IOptions<UpdaterOptions> options)
    {
        _httpClient = httpClient;
        _options = options;
    }

    public async Task<SignedDownloadUrlResult> RequestSignedDownloadUrlAsync(
        SignedDownloadUrlRequest urlRequest,
        UpdaterCredential credential,
        CancellationToken cancellationToken)
    {
        var baseUri = new Uri(_options.Value.UpdateApiBaseUrl.TrimEnd('/') + "/");
        var endpoint = new Uri(baseUri, "functions/v1/updater-signed-url");

        using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
            Content = JsonContent.Create(urlRequest)
        };
        HttpUpdateManifestClient.ApplyAuthHeaders(request, credential);

        using var response = await _httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);
        if (response.StatusCode is HttpStatusCode.BadGateway or HttpStatusCode.ServiceUnavailable or HttpStatusCode.GatewayTimeout)
        {
            throw new UpdaterControlPlaneException(
                response.StatusCode,
                "SUPABASE_UNAVAILABLE",
                $"Signed URL endpoint unavailable (HTTP {(int)response.StatusCode}).");
        }

        if (response.StatusCode is HttpStatusCode.Unauthorized)
        {
            throw new UpdaterControlPlaneException(
                response.StatusCode,
                "INVALID_INSTALLATION_CREDENTIAL",
                "Signed URL endpoint rejected installation credentials (HTTP 401).");
        }

        if (!response.IsSuccessStatusCode)
        {
            return new SignedDownloadUrlResult(
                false,
                null,
                null,
                $"SIGNED_URL_HTTP_{(int)response.StatusCode}",
                $"Signed URL request failed with HTTP {(int)response.StatusCode}.");
        }

        var result = await response.Content.ReadFromJsonAsync<SignedDownloadUrlResult>(JsonOptions, cancellationToken).ConfigureAwait(false);
        return result ?? new SignedDownloadUrlResult(false, null, null, "SIGNED_URL_EMPTY_RESPONSE", "Empty signed URL response.");
    }
}

public sealed class HttpUpdateStatusReporter : IUpdateStatusReporter
{
    private readonly HttpClient _httpClient;
    private readonly IOptions<UpdaterOptions> _options;

    public HttpUpdateStatusReporter(HttpClient httpClient, IOptions<UpdaterOptions> options)
    {
        _httpClient = httpClient;
        _options = options;
    }

    public async Task<bool> ReportStatusAsync(
        UpdateStatusReport report,
        UpdaterCredential credential,
        CancellationToken cancellationToken)
    {
        var baseUri = new Uri(_options.Value.UpdateApiBaseUrl.TrimEnd('/') + "/");
        var endpoint = new Uri(baseUri, "functions/v1/updater-status");

        using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
            Content = JsonContent.Create(report)
        };
        HttpUpdateManifestClient.ApplyAuthHeaders(request, credential);

        using var response = await _httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);
        return response.IsSuccessStatusCode;
    }
}
