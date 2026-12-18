using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Update source backed by GitHub Releases of a public repository: no account, server or
/// database is needed. Each release carries, as assets:
/// <list type="bullet">
/// <item><c>HitzQMS-Setup-v{version}-x64.exe</c> (the Authenticode-signed installer)</item>
/// <item><c>release-manifest.{channel}.json</c> and <c>release-manifest.{channel}.sig.b64</c> for each channel</item>
/// <item><c>release-manifest.{channel}.keyid</c> (the signing key id)</item>
/// </list>
/// The "stable" channel reads the repository's latest full release; other channels (pilot, canary)
/// also see pre-releases, so promoting a pilot release to stable is just clearing its pre-release flag.
/// GitHub is only a transport: the manifest must still pass the pinned Ed25519 key, and the installer
/// the manifest's SHA-512, size and Authenticode publisher, exactly as with the control plane.
/// </summary>
public static class GitHubReleaseAssets
{
    public static string ManifestName(string channel) => $"release-manifest.{channel}.json";
    public static string SignatureName(string channel) => $"release-manifest.{channel}.sig.b64";
    public static string KeyIdName(string channel) => $"release-manifest.{channel}.keyid";
}

/// <summary>Asset download links of the release whose manifest was fetched last (shared by the GitHub clients).</summary>
public sealed class GitHubReleaseState
{
    private readonly object _gate = new();
    private string? _tag;
    private Dictionary<string, Uri> _assets = new(StringComparer.Ordinal);

    public void Set(string tag, Dictionary<string, Uri> assets)
    {
        lock (_gate)
        {
            _tag = tag;
            _assets = assets;
        }
    }

    public (string? Tag, Uri? Url) Find(string assetName)
    {
        lock (_gate)
        {
            return (_tag, _assets.TryGetValue(assetName, out var url) ? url : null);
        }
    }
}

/// <summary>HTTPS GETs against GitHub that follow redirects only to GitHub hosts.</summary>
internal static class GitHubHttp
{
    internal const string UserAgent = "HitzQMS-Updater";
    private const int MaxRedirects = 5;

    internal static bool IsAllowedHost(Uri uri, UpdaterOptions options)
    {
        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var host = uri.Host.ToLowerInvariant();
        if (Uri.TryCreate(options.GitHubApiBaseUrl, UriKind.Absolute, out var api) &&
            string.Equals(host, api.Host, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return host is "github.com" or "api.github.com" || host.EndsWith(".githubusercontent.com", StringComparison.Ordinal);
    }

    internal static HttpRequestMessage NewRequest(Uri uri, string accept)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, uri);
        request.Headers.UserAgent.Add(new ProductInfoHeaderValue(UserAgent, "1.0"));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue(accept));
        request.Headers.TryAddWithoutValidation("X-GitHub-Api-Version", "2022-11-28");
        return request;
    }

    /// <summary>
    /// Follows GitHub's download redirects up to the final URL without reading the body.
    /// Returns the final URL (for the package downloader) or throws on a disallowed host or HTTP error.
    /// </summary>
    internal static async Task<Uri> ResolveDownloadUrlAsync(HttpClient http, Uri start, UpdaterOptions options, CancellationToken ct)
    {
        var current = start;
        for (var hop = 0; hop <= MaxRedirects; hop++)
        {
            if (!IsAllowedHost(current, options))
            {
                throw new UpdaterControlPlaneException(HttpStatusCode.Forbidden, "UPDATE_SOURCE_UNTRUSTED_HOST",
                    $"Release download redirected to a non-GitHub host: {current.Host}.");
            }

            using var request = NewRequest(current, "application/octet-stream");
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (IsRedirect(response.StatusCode))
            {
                current = NextLocation(current, response);
                continue;
            }

            ThrowIfError(response, "download");
            return current;
        }

        throw new UpdaterControlPlaneException(HttpStatusCode.LoopDetected, "UPDATE_SOURCE_UNAVAILABLE", "Too many redirects from GitHub.");
    }

    /// <summary>Downloads a small asset or API document, following redirects to GitHub hosts only.</summary>
    internal static async Task<byte[]> GetBytesAsync(HttpClient http, Uri start, string accept, long maxBytes, UpdaterOptions options, CancellationToken ct)
    {
        var current = start;
        for (var hop = 0; hop <= MaxRedirects; hop++)
        {
            if (!IsAllowedHost(current, options))
            {
                throw new UpdaterControlPlaneException(HttpStatusCode.Forbidden, "UPDATE_SOURCE_UNTRUSTED_HOST",
                    $"GitHub request redirected to a non-GitHub host: {current.Host}.");
            }

            using var request = NewRequest(current, accept);
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (IsRedirect(response.StatusCode))
            {
                current = NextLocation(current, response);
                continue;
            }

            ThrowIfError(response, current.AbsolutePath);
            if (response.Content.Headers.ContentLength is long len && len > maxBytes)
            {
                throw new UpdaterControlPlaneException(HttpStatusCode.RequestEntityTooLarge, "RELEASE_ASSET_MISSING",
                    $"GitHub response is larger than {maxBytes} bytes.");
            }

            await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            using var buffer = new MemoryStream();
            var chunk = new byte[16384];
            int read;
            while ((read = await stream.ReadAsync(chunk, ct).ConfigureAwait(false)) > 0)
            {
                if (buffer.Length + read > maxBytes)
                {
                    throw new UpdaterControlPlaneException(HttpStatusCode.RequestEntityTooLarge, "RELEASE_ASSET_MISSING",
                        $"GitHub response is larger than {maxBytes} bytes.");
                }

                buffer.Write(chunk, 0, read);
            }

            return buffer.ToArray();
        }

        throw new UpdaterControlPlaneException(HttpStatusCode.LoopDetected, "UPDATE_SOURCE_UNAVAILABLE", "Too many redirects from GitHub.");
    }

    private static bool IsRedirect(HttpStatusCode code) =>
        code is HttpStatusCode.Moved or HttpStatusCode.Found or HttpStatusCode.SeeOther
            or HttpStatusCode.TemporaryRedirect or HttpStatusCode.PermanentRedirect;

    private static Uri NextLocation(Uri current, HttpResponseMessage response)
    {
        var location = response.Headers.Location
            ?? throw new UpdaterControlPlaneException(response.StatusCode, "UPDATE_SOURCE_UNAVAILABLE", "GitHub redirect without a Location header.");
        return location.IsAbsoluteUri ? location : new Uri(current, location);
    }

    private static void ThrowIfError(HttpResponseMessage response, string what)
    {
        if (response.IsSuccessStatusCode)
        {
            return;
        }

        var code = (int)response.StatusCode;
        if (response.StatusCode == HttpStatusCode.NotFound)
        {
            throw new UpdaterControlPlaneException(response.StatusCode, "NO_RELEASE_PUBLISHED",
                $"GitHub returned 404 for {what}: no published release or asset.");
        }

        // 403/429 here are GitHub rate limits or outages, never a credential problem.
        throw new UpdaterControlPlaneException(response.StatusCode, "UPDATE_SOURCE_UNAVAILABLE",
            $"GitHub returned HTTP {code} for {what}.");
    }
}

public sealed class GitHubReleasesManifestClient : IUpdateManifestClient
{
    private const long MaxApiBytes = 2 * 1024 * 1024;
    private const long MaxManifestBytes = 256 * 1024;

    private readonly HttpClient _http;
    private readonly IOptions<UpdaterOptions> _options;
    private readonly GitHubReleaseState _state;

    public GitHubReleasesManifestClient(HttpClient http, IOptions<UpdaterOptions> options, GitHubReleaseState state)
    {
        _http = http;
        _options = options;
        _state = state;
    }

    public async Task<SignedManifestEnvelope> FetchLatestManifestAsync(
        string productId,
        string channel,
        UpdaterCredential credential,
        CancellationToken cancellationToken)
    {
        // The per-installation credential is never sent to GitHub: releases are public.
        var opts = _options.Value;
        var apiBase = opts.GitHubApiBaseUrl.TrimEnd('/');
        var repo = opts.GitHubRepository.Trim();
        var isStable = string.Equals(channel, "stable", StringComparison.OrdinalIgnoreCase);
        var endpoint = new Uri(isStable
            ? $"{apiBase}/repos/{repo}/releases/latest"
            : $"{apiBase}/repos/{repo}/releases?per_page=15");

        var json = await GitHubHttp.GetBytesAsync(_http, endpoint, "application/vnd.github+json", MaxApiBytes, opts, cancellationToken).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(json);
        var release = isStable ? doc.RootElement : PickNewestPublished(doc.RootElement);
        if (release.ValueKind != JsonValueKind.Object)
        {
            throw new UpdaterControlPlaneException(HttpStatusCode.NotFound, "NO_RELEASE_PUBLISHED", $"No published release in {repo}.");
        }

        var tag = release.TryGetProperty("tag_name", out var t) ? t.GetString() ?? string.Empty : string.Empty;
        var assets = new Dictionary<string, Uri>(StringComparer.Ordinal);
        if (release.TryGetProperty("assets", out var list) && list.ValueKind == JsonValueKind.Array)
        {
            foreach (var a in list.EnumerateArray())
            {
                var name = a.TryGetProperty("name", out var n) ? n.GetString() : null;
                var url = a.TryGetProperty("browser_download_url", out var u) ? u.GetString() : null;
                if (!string.IsNullOrEmpty(name) && Uri.TryCreate(url, UriKind.Absolute, out var uri))
                {
                    assets[name] = uri;
                }
            }
        }

        _state.Set(tag, assets);

        Uri Require(string name) => assets.TryGetValue(name, out var uri)
            ? uri
            : throw new UpdaterControlPlaneException(HttpStatusCode.NotFound, "RELEASE_ASSET_MISSING",
                $"Release {tag} has no '{name}' asset for channel '{channel}'.");

        var manifestUrl = Require(GitHubReleaseAssets.ManifestName(channel));
        var signatureUrl = Require(GitHubReleaseAssets.SignatureName(channel));
        var keyIdUrl = Require(GitHubReleaseAssets.KeyIdName(channel));

        // Exact raw bytes: the Ed25519 signature is verified over these before any parsing.
        var rawManifest = await GitHubHttp.GetBytesAsync(_http, manifestUrl, "application/octet-stream", MaxManifestBytes, opts, cancellationToken).ConfigureAwait(false);
        var sigText = Encoding.UTF8.GetString(await GitHubHttp.GetBytesAsync(_http, signatureUrl, "application/octet-stream", 4096, opts, cancellationToken).ConfigureAwait(false)).Trim();
        var keyId = Encoding.UTF8.GetString(await GitHubHttp.GetBytesAsync(_http, keyIdUrl, "application/octet-stream", 256, opts, cancellationToken).ConfigureAwait(false)).Trim();

        byte[] signature;
        try
        {
            signature = Convert.FromBase64String(sigText);
        }
        catch (FormatException)
        {
            signature = [];
        }

        return new SignedManifestEnvelope(rawManifest, signature, keyId, manifestUrl.ToString());
    }

    private static JsonElement PickNewestPublished(JsonElement releases)
    {
        if (releases.ValueKind != JsonValueKind.Array)
        {
            return default;
        }

        // GitHub lists releases newest first; drafts are never served to installations.
        foreach (var r in releases.EnumerateArray())
        {
            var isDraft = r.TryGetProperty("draft", out var d) && d.ValueKind == JsonValueKind.True;
            if (!isDraft)
            {
                return r;
            }
        }

        return default;
    }
}

/// <summary>
/// With GitHub Releases there is no remote authorization step: the signed manifest is the authority.
/// The orchestrator has already enforced channel, product, version and maintenance-window rules.
/// </summary>
public sealed class GitHubReleasesAuthorizationClient : IInstallationAuthorizationClient
{
    public Task<InstallationAuthorizationResult> AuthorizeInstallationAsync(
        InstallationAuthorizationRequest request,
        UpdaterCredential credential,
        CancellationToken cancellationToken) =>
        Task.FromResult(new InstallationAuthorizationResult(
            true, $"github-release-{request.TargetVersion}-{Guid.NewGuid():N}", null, null, null));
}

public sealed class GitHubReleasesDownloadUrlClient : ISignedDownloadUrlClient
{
    private readonly HttpClient _http;
    private readonly IOptions<UpdaterOptions> _options;
    private readonly GitHubReleaseState _state;

    public GitHubReleasesDownloadUrlClient(HttpClient http, IOptions<UpdaterOptions> options, GitHubReleaseState state)
    {
        _http = http;
        _options = options;
        _state = state;
    }

    public async Task<SignedDownloadUrlResult> RequestSignedDownloadUrlAsync(
        SignedDownloadUrlRequest request,
        UpdaterCredential credential,
        CancellationToken cancellationToken)
    {
        var fileName = Path.GetFileName(request.PackagePath ?? string.Empty);
        var (tag, url) = _state.Find(fileName);
        if (string.IsNullOrEmpty(fileName) || url is null)
        {
            return new SignedDownloadUrlResult(false, null, null, "RELEASE_ASSET_MISSING",
                $"Release {tag ?? "(none)"} has no installer asset named '{fileName}'.");
        }

        // GitHub answers asset links with a redirect to a short-lived storage URL; resolve it here
        // so the package downloader (which never follows redirects) fetches it directly.
        var finalUrl = await GitHubHttp.ResolveDownloadUrlAsync(_http, url, _options.Value, cancellationToken).ConfigureAwait(false);
        return new SignedDownloadUrlResult(true, finalUrl, null, null, null);
    }
}

/// <summary>Nothing is reported back to GitHub; every attempt is already in the local audit log.</summary>
public sealed class LocalOnlyUpdateStatusReporter : IUpdateStatusReporter
{
    public Task<bool> ReportStatusAsync(UpdateStatusReport report, UpdaterCredential credential, CancellationToken cancellationToken) =>
        Task.FromResult(true);
}

/// <summary>
/// With GitHub Releases no server issues installation credentials. On first run this creates a
/// random per-installation id and token in the DPAPI vault, so the audit log and state keep a
/// stable installation id. The token is never sent anywhere.
/// </summary>
public sealed class SelfProvisioningCredentialStore : IUpdateCredentialStore
{
    private readonly IUpdateCredentialStore _inner;

    public SelfProvisioningCredentialStore(IUpdateCredentialStore inner) => _inner = inner;

    public async Task<UpdaterCredential?> LoadCredentialAsync(CancellationToken cancellationToken)
    {
        var existing = await _inner.LoadCredentialAsync(cancellationToken).ConfigureAwait(false);
        if (existing is not null)
        {
            return existing;
        }

        var created = new UpdaterCredential
        {
            InstallationId = $"inst-{Guid.NewGuid():N}",
            UpdateToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant()
        };
        await _inner.SaveCredentialAsync(created, cancellationToken).ConfigureAwait(false);
        return created;
    }

    public Task SaveCredentialAsync(UpdaterCredential credential, CancellationToken cancellationToken) =>
        _inner.SaveCredentialAsync(credential, cancellationToken);
}
