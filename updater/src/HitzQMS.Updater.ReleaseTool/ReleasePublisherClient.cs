using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;

namespace HitzQMS.Updater.ReleaseTool;

public sealed record PublishReleaseRequest(
    Uri PublishApiBaseUri,
    string PublisherId,
    string PublisherToken,
    SignedReleaseArtifact SignedArtifact,
    string RolloutStage,
    int RolloutPercentage,
    string ApprovedBy);

public sealed record PublishReleaseResult(
    bool Success,
    HttpStatusCode? StatusCode,
    string? ErrorCode,
    string? ErrorMessage);

/// <summary>
/// Publishes an approved, signed release to the restricted updater-publish-release API.
/// Supports staged deployment: pilot, limited rollout, and stable release.
/// </summary>
public sealed class ReleasePublisherClient
{
    private static readonly HashSet<string> AllowedStages = new(StringComparer.OrdinalIgnoreCase)
    {
        "pilot",
        "limited",
        "stable",
        "halted"
    };

    private readonly HttpClient _httpClient;

    public ReleasePublisherClient(HttpClient httpClient)
    {
        _httpClient = httpClient;
    }

    public async Task<PublishReleaseResult> PublishAsync(
        PublishReleaseRequest request,
        CancellationToken cancellationToken)
    {
        if (!AllowedStages.Contains(request.RolloutStage))
        {
            return new PublishReleaseResult(false, null, "INVALID_ROLLOUT_STAGE", $"Unsupported rollout stage '{request.RolloutStage}'.");
        }

        if (!string.Equals(request.PublishApiBaseUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return new PublishReleaseResult(false, null, "INSECURE_PUBLISH_URI", "Publishing API must use HTTPS.");
        }

        if (string.IsNullOrWhiteSpace(request.PublisherId) || string.IsNullOrWhiteSpace(request.PublisherToken))
        {
            return new PublishReleaseResult(false, null, "MISSING_PUBLISHER_CREDENTIALS", "Restricted publisher ID and token are required.");
        }

        var endpoint = new Uri(new Uri(request.PublishApiBaseUri.ToString().TrimEnd('/') + "/"), "functions/v1/updater-publish-release");
        var payload = new
        {
            manifestRawJson = Encoding.UTF8.GetString(request.SignedArtifact.RawManifestBytes),
            manifestSignatureBase64 = Convert.ToBase64String(request.SignedArtifact.DetachedSignatureBytes),
            signingKeyId = request.SignedArtifact.SigningKeyId,
            rolloutStage = request.RolloutStage.ToLowerInvariant(),
            rolloutPercentage = Math.Clamp(request.RolloutPercentage, 0, 100),
            approvedBy = request.ApprovedBy
        };

        using var httpRequest = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
            Content = JsonContent.Create(payload)
        };
        httpRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", request.PublisherToken);
        httpRequest.Headers.TryAddWithoutValidation("X-HitzQMS-Publisher-Id", request.PublisherId);

        try
        {
            using var response = await _httpClient.SendAsync(httpRequest, cancellationToken).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                return new PublishReleaseResult(
                    false,
                    response.StatusCode,
                    $"PUBLISH_HTTP_{(int)response.StatusCode}",
                    $"Restricted release publishing API rejected release (HTTP {(int)response.StatusCode}).");
            }

            return new PublishReleaseResult(true, response.StatusCode, null, null);
        }
        catch (HttpRequestException ex)
        {
            return new PublishReleaseResult(false, null, "PUBLISH_NETWORK_ERROR", $"Release publish request failed: {ex.Message}");
        }
    }
}
