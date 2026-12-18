using System.Security.Cryptography;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Security;

/// <summary>
/// Validates staged installer package size, constant-time SHA-512 digest, and Authenticode signature/publisher.
/// </summary>
public sealed class Sha512PackageValidator : IPackageValidator
{
    private readonly IAuthenticodeVerifier _authenticodeVerifier;
    private readonly IOptions<UpdaterOptions> _options;

    public Sha512PackageValidator(
        IAuthenticodeVerifier authenticodeVerifier,
        IOptions<UpdaterOptions> options)
    {
        _authenticodeVerifier = authenticodeVerifier;
        _options = options;
    }

    public async Task<PackageValidationResult> ValidateAsync(
        string stagedPackagePath,
        ReleaseManifest manifest,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(stagedPackagePath) || !File.Exists(stagedPackagePath))
        {
            return new PackageValidationResult(
                false,
                0,
                null,
                null,
                "PACKAGE_MISSING",
                "Staged package file does not exist.");
        }

        // Ensure package resides inside the protected staging directory.
        var fullStagingDir = Path.GetFullPath(_options.Value.StagingDirectory)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var fullPackagePath = Path.GetFullPath(stagedPackagePath);

        if (!fullPackagePath.StartsWith(fullStagingDir, StringComparison.OrdinalIgnoreCase))
        {
            return new PackageValidationResult(
                false,
                0,
                null,
                null,
                "PACKAGE_OUTSIDE_STAGING",
                "Refusing to validate package outside the protected staging directory.");
        }

        var fileInfo = new FileInfo(fullPackagePath);
        if (fileInfo.Length != manifest.PackageSizeBytes)
        {
            return new PackageValidationResult(
                false,
                fileInfo.Length,
                null,
                null,
                "PACKAGE_SIZE_MISMATCH",
                $"Package size {fileInfo.Length} bytes does not match manifest size {manifest.PackageSizeBytes} bytes.");
        }

        byte[] actualHashBytes;
        await using (var stream = new FileStream(
            fullPackagePath,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            bufferSize: 81920,
            useAsync: true))
        {
            actualHashBytes = await SHA512.HashDataAsync(stream, cancellationToken).ConfigureAwait(false);
        }

        var actualSha512Hex = Convert.ToHexString(actualHashBytes).ToLowerInvariant();
        byte[] expectedHashBytes;
        try
        {
            expectedHashBytes = Convert.FromHexString(manifest.Sha512);
        }
        catch (FormatException)
        {
            return new PackageValidationResult(
                false,
                fileInfo.Length,
                actualSha512Hex,
                null,
                "PACKAGE_EXPECTED_HASH_INVALID",
                "Manifest SHA-512 hex string is malformed.");
        }

        if (expectedHashBytes.Length != actualHashBytes.Length ||
            !CryptographicOperations.FixedTimeEquals(actualHashBytes, expectedHashBytes))
        {
            return new PackageValidationResult(
                false,
                fileInfo.Length,
                actualSha512Hex,
                null,
                "PACKAGE_SHA512_MISMATCH",
                "Computed SHA-512 hash does not match signed manifest hash.");
        }

        var authResult = _authenticodeVerifier.VerifyFile(fullPackagePath, manifest.AuthenticodePublisher);
        // Without a code-signing certificate (RequireAuthenticodeSignature=false) the installer is still
        // bound to the Ed25519-signed manifest through its exact SHA-512 and size, checked above.
        if (!authResult.IsValid && _options.Value.RequireAuthenticodeSignature)
        {
            return new PackageValidationResult(
                false,
                fileInfo.Length,
                actualSha512Hex,
                authResult,
                authResult.FailureCode ?? "AUTHENTICODE_FAILED",
                authResult.FailureReason ?? "Authenticode verification failed.");
        }

        return new PackageValidationResult(
            true,
            fileInfo.Length,
            actualSha512Hex,
            authResult,
            null,
            null);
    }
}
