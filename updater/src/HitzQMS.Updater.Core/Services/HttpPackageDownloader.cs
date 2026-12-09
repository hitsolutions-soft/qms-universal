using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Downloads installer artifacts into a protected staging directory using atomic .part files,
/// strict size bounds, and interrupted-download detection.
/// </summary>
public sealed class HttpPackageDownloader : IPackageDownloader
{
    private readonly HttpClient _httpClient;
    private readonly IOptions<UpdaterOptions> _options;

    public HttpPackageDownloader(HttpClient httpClient, IOptions<UpdaterOptions> options)
    {
        _httpClient = httpClient;
        _options = options;
    }

    public async Task<PackageDownloadResult> DownloadToStagingAsync(
        Uri signedDownloadUri,
        ReleaseManifest manifest,
        string stagingDirectory,
        CancellationToken cancellationToken)
    {
        if (signedDownloadUri is null || !string.Equals(signedDownloadUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return new PackageDownloadResult(
                false,
                null,
                0,
                false,
                "DOWNLOAD_INSECURE_URI",
                "Signed download URL must use HTTPS.");
        }

        if (!ReleaseManifest.IsSafePackagePath(manifest.PackagePath))
        {
            return new PackageDownloadResult(
                false,
                null,
                0,
                false,
                "DOWNLOAD_UNSAFE_PATH",
                "Manifest packagePath failed safety validation.");
        }

        var safeFileName = Path.GetFileName(manifest.PackagePath);
        if (string.IsNullOrWhiteSpace(safeFileName))
        {
            return new PackageDownloadResult(false, null, 0, false, "DOWNLOAD_INVALID_FILENAME", "Unable to resolve safe installer filename.");
        }

        Directory.CreateDirectory(stagingDirectory);
        var finalPath = Path.Combine(stagingDirectory, $"{manifest.ReleaseVersion}_{safeFileName}");
        var partPath = $"{finalPath}.{Guid.NewGuid():N}.part";
        var maxBytes = Math.Min(_options.Value.MaxPackageSizeBytes, manifest.PackageSizeBytes);

        long totalBytesRead = 0;

        try
        {
            using var response = await _httpClient.GetAsync(
                signedDownloadUri,
                HttpCompletionOption.ResponseHeadersRead,
                cancellationToken).ConfigureAwait(false);

            if (!response.IsSuccessStatusCode)
            {
                var isExpiredUrl = response.StatusCode is System.Net.HttpStatusCode.Unauthorized
                    or System.Net.HttpStatusCode.Forbidden
                    or System.Net.HttpStatusCode.Gone;

                return new PackageDownloadResult(
                    false,
                    null,
                    0,
                    false,
                    isExpiredUrl ? "DOWNLOAD_URL_EXPIRED" : $"DOWNLOAD_HTTP_{(int)response.StatusCode}",
                    isExpiredUrl
                        ? $"Signed download URL expired or was rejected by storage (HTTP {(int)response.StatusCode})."
                        : $"Artifact download failed with HTTP {(int)response.StatusCode}.",
                    WasUrlExpired: isExpiredUrl);
            }

            if (response.Content.Headers.ContentLength is long contentLength &&
                contentLength != manifest.PackageSizeBytes)
            {
                return new PackageDownloadResult(
                    false,
                    null,
                    0,
                    false,
                    "DOWNLOAD_CONTENT_LENGTH_MISMATCH",
                    $"Server Content-Length ({contentLength}) does not match manifest size ({manifest.PackageSizeBytes}).");
            }

            await using (var remoteStream = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false))
            await using (var fileStream = new FileStream(partPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true))
            {
                var buffer = new byte[81920];
                int read;
                while ((read = await remoteStream.ReadAsync(buffer, cancellationToken).ConfigureAwait(false)) > 0)
                {
                    totalBytesRead += read;
                    if (totalBytesRead > maxBytes)
                    {
                        return new PackageDownloadResult(
                            false,
                            null,
                            totalBytesRead,
                            false,
                            "DOWNLOAD_SIZE_EXCEEDED",
                            $"Download exceeded expected size limit of {maxBytes} bytes.");
                    }

                    await fileStream.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
                }

                await fileStream.FlushAsync(cancellationToken).ConfigureAwait(false);
            }

            if (totalBytesRead != manifest.PackageSizeBytes)
            {
                TryDelete(partPath);
                return new PackageDownloadResult(
                    false,
                    null,
                    totalBytesRead,
                    WasInterrupted: true,
                    "DOWNLOAD_TRUNCATED",
                    $"Interrupted download: received {totalBytesRead} bytes but manifest requires {manifest.PackageSizeBytes} bytes.");
            }

            WindowsAclHardener.TryHardenFile(partPath);
            File.Move(partPath, finalPath, overwrite: true);
            WindowsAclHardener.TryHardenFile(finalPath);

            return new PackageDownloadResult(
                true,
                finalPath,
                totalBytesRead,
                WasInterrupted: false,
                null,
                null);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            TryDelete(partPath);
            return new PackageDownloadResult(false, null, totalBytesRead, WasInterrupted: true, "DOWNLOAD_TIMEOUT", "Package download timed out.");
        }
        catch (IOException ex)
        {
            TryDelete(partPath);
            return new PackageDownloadResult(false, null, totalBytesRead, WasInterrupted: true, "DOWNLOAD_INTERRUPTED", $"Package download interrupted: {ex.Message}");
        }
        catch (HttpRequestException ex)
        {
            TryDelete(partPath);
            return new PackageDownloadResult(false, null, totalBytesRead, WasInterrupted: true, "DOWNLOAD_NETWORK_ERROR", $"Network error during package download: {ex.Message}");
        }
        finally
        {
            TryDelete(partPath);
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch
        {
            // Best-effort cleanup of .part file.
        }
    }
}
