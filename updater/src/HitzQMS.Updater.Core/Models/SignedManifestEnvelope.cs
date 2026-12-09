namespace HitzQMS.Updater.Core.Models;

/// <summary>
/// Carries the exact raw UTF-8 manifest bytes alongside its detached Ed25519 signature.
/// Signature verification is ALWAYS performed over RawManifestBytes prior to deserialization.
/// </summary>
public sealed record SignedManifestEnvelope(
    byte[] RawManifestBytes,
    byte[] DetachedSignatureBytes,
    string KeyId,
    string SourceUri);

public sealed record ManifestVerificationResult(
    bool IsValid,
    ReleaseManifest? Manifest,
    string? FailureCode,
    string? FailureReason)
{
    public static ManifestVerificationResult Success(ReleaseManifest manifest) =>
        new(true, manifest, null, null);

    public static ManifestVerificationResult Failure(string code, string reason) =>
        new(false, null, code, reason);
}
