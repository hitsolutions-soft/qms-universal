using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;

namespace HitzQMS.Updater.ReleaseTool;

public sealed record ReleaseSigningRequest(
    string InstallerFilePath,
    string ReleaseVersion,
    string ReleaseChannel,
    string MinimumUpdaterVersion,
    string PackagePath,
    AuthenticodePublisherIdentity ExpectedAuthenticodePublisher,
    UpdateClassification Classification,
    string SigningKeyId,
    byte[] Ed25519PrivateKeySeed32Bytes,
    string? PinnedPublicKeyBase64 = null,
    bool RequireAuthenticodeVerification = true);

public sealed record SignedReleaseArtifact(
    ReleaseManifest Manifest,
    byte[] RawManifestBytes,
    byte[] DetachedSignatureBytes,
    string SigningKeyId,
    string DerivedPublicKeyBase64);

/// <summary>
/// Generates versioned release manifests, verifies package size, SHA-512, Authenticode signature,
/// SemVer/channel validity, and signs exact raw UTF-8 manifest bytes with a detached Ed25519 signature.
/// Never generates or persists production private signing keys in the repository.
/// </summary>
public sealed class ReleaseSigningService
{
    private const int Ed25519SeedLength = 32;
    private readonly IAuthenticodeVerifier _authenticodeVerifier;
    private readonly IClock _clock;

    public ReleaseSigningService(IAuthenticodeVerifier authenticodeVerifier, IClock clock)
    {
        _authenticodeVerifier = authenticodeVerifier;
        _clock = clock;
    }

    public async Task<SignedReleaseArtifact> BuildAndSignManifestAsync(
        ReleaseSigningRequest request,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(request);

        if (string.IsNullOrWhiteSpace(request.InstallerFilePath) || !File.Exists(request.InstallerFilePath))
        {
            throw new FileNotFoundException("Installer package file not found for manifest signing.", request.InstallerFilePath);
        }

        if (request.Ed25519PrivateKeySeed32Bytes is null || request.Ed25519PrivateKeySeed32Bytes.Length != Ed25519SeedLength)
        {
            throw new ArgumentException($"Ed25519 private key seed must be exactly {Ed25519SeedLength} bytes.");
        }

        if (string.IsNullOrWhiteSpace(request.SigningKeyId))
        {
            throw new ArgumentException("SigningKeyId is required.");
        }

        if (request.RequireAuthenticodeVerification)
        {
            var auth = _authenticodeVerifier.VerifyFile(request.InstallerFilePath, request.ExpectedAuthenticodePublisher);
            if (!auth.IsValid)
            {
                throw new InvalidOperationException(
                    $"RELEASE_AUTHENTICODE_FAILED: Installer failed Authenticode verification before manifest signing ({auth.FailureCode}: {auth.FailureReason}).");
            }
        }

        var fileInfo = new FileInfo(request.InstallerFilePath);
        byte[] sha512Bytes;
        await using (var fs = new FileStream(request.InstallerFilePath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, true))
        {
            sha512Bytes = await SHA512.HashDataAsync(fs, cancellationToken).ConfigureAwait(false);
        }

        var manifest = new ReleaseManifest
        {
            SchemaVersion = ReleaseManifest.SupportedSchemaVersion,
            ProductId = ReleaseManifest.UniversalProductId,
            ReleaseVersion = request.ReleaseVersion.Trim(),
            ReleaseChannel = request.ReleaseChannel.Trim().ToLowerInvariant(),
            MinimumUpdaterVersion = request.MinimumUpdaterVersion.Trim(),
            PackagePath = request.PackagePath.Trim(),
            Sha512 = Convert.ToHexString(sha512Bytes).ToLowerInvariant(),
            PackageSizeBytes = fileInfo.Length,
            AuthenticodePublisher = request.ExpectedAuthenticodePublisher,
            ReleaseTimestampUtc = _clock.UtcNow,
            Classification = request.Classification
        };

        var validationErrors = manifest.Validate(
            ReleaseManifest.UniversalProductId,
            manifest.ReleaseChannel,
            2L * 1024L * 1024L * 1024L,
            _clock.UtcNow);

        if (validationErrors.Count > 0)
        {
            throw new InvalidOperationException("RELEASE_MANIFEST_INVALID: " + string.Join(" ", validationErrors));
        }

        var rawManifestBytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(manifest));

        var privateKey = new Ed25519PrivateKeyParameters(request.Ed25519PrivateKeySeed32Bytes, 0);
        var derivedPublicKeyBytes = privateKey.GeneratePublicKey().GetEncoded();
        var derivedPublicKeyB64 = Convert.ToBase64String(derivedPublicKeyBytes);

        if (!string.IsNullOrWhiteSpace(request.PinnedPublicKeyBase64) &&
            !string.Equals(request.PinnedPublicKeyBase64.Trim(), derivedPublicKeyB64, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                "SIGNING_KEY_PIN_MISMATCH: Derived Ed25519 public key does not match the pinned production public key.");
        }

        var signer = new Ed25519Signer();
        signer.Init(true, privateKey);
        signer.BlockUpdate(rawManifestBytes, 0, rawManifestBytes.Length);
        var detachedSignature = signer.GenerateSignature();

        // Immediate self-verification over exact raw bytes against public key.
        var verifier = new Ed25519Signer();
        verifier.Init(false, new Ed25519PublicKeyParameters(derivedPublicKeyBytes, 0));
        verifier.BlockUpdate(rawManifestBytes, 0, rawManifestBytes.Length);
        if (!verifier.VerifySignature(detachedSignature))
        {
            throw new CryptographicException("Self-verification of generated Ed25519 detached signature failed.");
        }

        return new SignedReleaseArtifact(
            manifest,
            rawManifestBytes,
            detachedSignature,
            request.SigningKeyId,
            derivedPublicKeyB64);
    }
}
