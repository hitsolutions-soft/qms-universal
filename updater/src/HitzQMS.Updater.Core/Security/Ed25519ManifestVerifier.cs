using System.Text.Json;
using System.Text.Json.Serialization;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;

namespace HitzQMS.Updater.Core.Security;

/// <summary>
/// Verifies detached Ed25519 signatures over exact raw manifest bytes against pinned public keys
/// BEFORE deserializing JSON. Private keys are never loaded or stored by the updater.
/// </summary>
public sealed class Ed25519ManifestVerifier : IManifestSignatureVerifier
{
    private const int Ed25519PublicKeyLength = 32;
    private const int Ed25519SignatureLength = 64;

    private static readonly JsonSerializerOptions StrictJsonOptions = new()
    {
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowTrailingCommas = false,
        ReadCommentHandling = JsonCommentHandling.Disallow
    };

    private readonly IOptions<UpdaterOptions> _options;
    private readonly IClock _clock;

    public Ed25519ManifestVerifier(IOptions<UpdaterOptions> options, IClock clock)
    {
        _options = options;
        _clock = clock;
    }

    public ManifestVerificationResult VerifyAndParse(
        SignedManifestEnvelope envelope,
        string expectedProductId,
        string expectedChannel,
        long maxPackageSizeBytes)
    {
        if (envelope is null || envelope.RawManifestBytes is null || envelope.RawManifestBytes.Length == 0)
        {
            return ManifestVerificationResult.Failure("MANIFEST_EMPTY", "Manifest payload bytes are empty.");
        }

        if (envelope.DetachedSignatureBytes is null || envelope.DetachedSignatureBytes.Length != Ed25519SignatureLength)
        {
            return ManifestVerificationResult.Failure(
                "MANIFEST_SIGNATURE_MALFORMED",
                $"Detached Ed25519 signature must be exactly {Ed25519SignatureLength} bytes.");
        }

        var pinnedKeys = _options.Value.PinnedEd25519PublicKeys;
        if (pinnedKeys is null || pinnedKeys.Count == 0)
        {
            return ManifestVerificationResult.Failure(
                "MANIFEST_NO_PINNED_KEYS",
                "No pinned Ed25519 public keys are configured; failing closed.");
        }

        if (string.IsNullOrWhiteSpace(envelope.KeyId) ||
            !pinnedKeys.TryGetValue(envelope.KeyId, out var publicKeyBase64) ||
            string.IsNullOrWhiteSpace(publicKeyBase64))
        {
            return ManifestVerificationResult.Failure(
                "MANIFEST_UNKNOWN_KEY_ID",
                $"Manifest signing keyId '{envelope.KeyId}' is not in the pinned public key set.");
        }

        byte[] publicKeyBytes;
        try
        {
            publicKeyBytes = Convert.FromBase64String(publicKeyBase64.Trim());
        }
        catch (FormatException)
        {
            return ManifestVerificationResult.Failure(
                "MANIFEST_INVALID_PINNED_KEY",
                $"Pinned public key for keyId '{envelope.KeyId}' is not valid Base64.");
        }

        if (publicKeyBytes.Length != Ed25519PublicKeyLength)
        {
            return ManifestVerificationResult.Failure(
                "MANIFEST_INVALID_PINNED_KEY",
                $"Pinned Ed25519 public key for keyId '{envelope.KeyId}' must be exactly {Ed25519PublicKeyLength} bytes.");
        }

        // Verify detached Ed25519 signature over the EXACT raw manifest bytes before any JSON parsing.
        var signer = new Ed25519Signer();
        signer.Init(false, new Ed25519PublicKeyParameters(publicKeyBytes, 0));
        signer.BlockUpdate(envelope.RawManifestBytes, 0, envelope.RawManifestBytes.Length);

        if (!signer.VerifySignature(envelope.DetachedSignatureBytes))
        {
            return ManifestVerificationResult.Failure(
                "MANIFEST_SIGNATURE_INVALID",
                "Detached Ed25519 signature verification failed against pinned public key.");
        }

        ReleaseManifest? manifest;
        try
        {
            manifest = JsonSerializer.Deserialize<ReleaseManifest>(envelope.RawManifestBytes, StrictJsonOptions);
        }
        catch (JsonException ex)
        {
            return ManifestVerificationResult.Failure(
                "MANIFEST_JSON_INVALID",
                $"Signed manifest JSON could not be parsed strictly: {ex.Message}");
        }

        if (manifest is null)
        {
            return ManifestVerificationResult.Failure("MANIFEST_JSON_NULL", "Deserialized manifest was null.");
        }

        var validationErrors = manifest.Validate(
            expectedProductId,
            expectedChannel,
            maxPackageSizeBytes,
            _clock.UtcNow);

        if (validationErrors.Count > 0)
        {
            return ManifestVerificationResult.Failure(
                "MANIFEST_SCHEMA_INVALID",
                string.Join(" ", validationErrors));
        }

        return ManifestVerificationResult.Success(manifest);
    }
}
