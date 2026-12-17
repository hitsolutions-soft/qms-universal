using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Models;
using Org.BouncyCastle.Crypto.Generators;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;
using Org.BouncyCastle.Security;

namespace HitzQMS.Updater.Tests.Helpers;

/// <summary>
/// Generates an ephemeral Ed25519 keypair purely in memory for unit tests.
/// Private keys are NEVER persisted to disk or checked into Git.
/// </summary>
public sealed class TestEd25519KeyPair
{
    private readonly Ed25519PrivateKeyParameters _privateKey;

    public string KeyId { get; }
    public byte[] PublicKeyBytes { get; }
    public string PublicKeyBase64 => Convert.ToBase64String(PublicKeyBytes);

    public TestEd25519KeyPair(string keyId = "test-release-key-v1")
    {
        KeyId = keyId;
        var generator = new Ed25519KeyPairGenerator();
        generator.Init(new Ed25519KeyGenerationParameters(new SecureRandom()));
        var pair = generator.GenerateKeyPair();
        _privateKey = (Ed25519PrivateKeyParameters)pair.Private;
        PublicKeyBytes = ((Ed25519PublicKeyParameters)pair.Public).GetEncoded();
    }

    public byte[] Sign(byte[] rawBytes)
    {
        var signer = new Ed25519Signer();
        signer.Init(true, _privateKey);
        signer.BlockUpdate(rawBytes, 0, rawBytes.Length);
        return signer.GenerateSignature();
    }

    public static (byte[] RawManifestBytes, byte[] SignatureBytes, ReleaseManifest Manifest) CreateSignedManifest(
        TestEd25519KeyPair keyPair,
        byte[] packageBytes,
        DateTimeOffset releaseTimestampUtc,
        string releaseVersion = "2.1.0",
        string channel = "stable",
        string minimumUpdaterVersion = "1.0.0",
        string packagePath = "releases/stable/2.1.0/HitzQMS-Setup-v2.1.0-x64.exe",
        string publisherSubject = "CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK",
        string? publisherThumbprintSha256 = null,
        UpdateClassification classification = UpdateClassification.Optional,
        string? sha512Override = null,
        long? sizeOverride = null,
        int? maxSupportedMigration = null)
    {
        var sha512 = sha512Override ?? Convert.ToHexString(SHA512.HashData(packageBytes)).ToLowerInvariant();
        var manifest = new ReleaseManifest
        {
            SchemaVersion = ReleaseManifest.SupportedSchemaVersion,
            ProductId = ReleaseManifest.UniversalProductId,
            ReleaseVersion = releaseVersion,
            ReleaseChannel = channel,
            MinimumUpdaterVersion = minimumUpdaterVersion,
            PackagePath = packagePath,
            Sha512 = sha512,
            PackageSizeBytes = sizeOverride ?? packageBytes.LongLength,
            AuthenticodePublisher = new AuthenticodePublisherIdentity(publisherSubject, publisherThumbprintSha256),
            ReleaseTimestampUtc = releaseTimestampUtc,
            Classification = classification,
            MaxSupportedMigration = maxSupportedMigration
        };

        var rawBytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(manifest));
        var signature = keyPair.Sign(rawBytes);
        return (rawBytes, signature, manifest);
    }
}
