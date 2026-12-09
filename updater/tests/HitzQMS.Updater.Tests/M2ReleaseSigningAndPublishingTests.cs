using System.Net;
using System.Security.Cryptography;
using System.Text;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Mocks;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.ReleaseTool;
using HitzQMS.Updater.Tests.Helpers;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class M2ReleaseSigningAndPublishingTests
{
    [Fact]
    public async Task ReleaseSigningService_Signs_Manifest_And_Verifies_Against_Pinned_Public_Key()
    {
        var tempInstaller = Path.Combine(Path.GetTempPath(), $"HitzQMS-Setup-v2.1.0-x64-{Guid.NewGuid():N}.exe");
        var seed = RandomNumberGenerator.GetBytes(32);
        try
        {
            await File.WriteAllBytesAsync(tempInstaller, Encoding.UTF8.GetBytes("SIGNED-INSTALLER-TEST-CONTENT-2.1.0"));
            var authVerifier = new ConfigurableAuthenticodeVerifier();
            var clock = new FakeClock();
            var signingService = new ReleaseSigningService(authVerifier, clock);

            var signed = await signingService.BuildAndSignManifestAsync(
                new ReleaseSigningRequest(
                    InstallerFilePath: tempInstaller,
                    ReleaseVersion: "2.1.0",
                    ReleaseChannel: "stable",
                    MinimumUpdaterVersion: "1.0.0",
                    PackagePath: "releases/stable/2.1.0/HitzQMS-Setup-v2.1.0-x64.exe",
                    ExpectedAuthenticodePublisher: new AuthenticodePublisherIdentity(authVerifier.SignerSubject),
                    Classification: UpdateClassification.Optional,
                    SigningKeyId: "release-key-prod-2026-v1",
                    Ed25519PrivateKeySeed32Bytes: seed,
                    RequireAuthenticodeVerification: true),
                CancellationToken.None);

            // Verify using the updater's own Ed25519ManifestVerifier with the derived pinned public key.
            var opts = Microsoft.Extensions.Options.Options.Create(new UpdaterOptions
            {
                PinnedEd25519PublicKeys = new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    [signed.SigningKeyId] = signed.DerivedPublicKeyBase64
                }
            });
            var verifier = new Ed25519ManifestVerifier(opts, clock);
            var verifyResult = verifier.VerifyAndParse(
                new SignedManifestEnvelope(signed.RawManifestBytes, signed.DetachedSignatureBytes, signed.SigningKeyId, "ci-test"),
                ReleaseManifest.UniversalProductId,
                "stable",
                1024L * 1024L * 1024L);

            Assert.True(verifyResult.IsValid);
            Assert.Equal("2.1.0", verifyResult.Manifest!.ReleaseVersion);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(seed);
            if (File.Exists(tempInstaller)) File.Delete(tempInstaller);
        }
    }

    [Fact]
    public async Task ReleaseSigningService_Refuses_Unsigned_Installer_When_Authenticode_Required()
    {
        var tempInstaller = Path.Combine(Path.GetTempPath(), $"unsigned-{Guid.NewGuid():N}.exe");
        var seed = RandomNumberGenerator.GetBytes(32);
        try
        {
            await File.WriteAllBytesAsync(tempInstaller, [0x4D, 0x5A, 0x01, 0x02]);
            var authVerifier = new ConfigurableAuthenticodeVerifier { ShouldSucceed = false };
            var signingService = new ReleaseSigningService(authVerifier, new FakeClock());

            var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                signingService.BuildAndSignManifestAsync(
                    new ReleaseSigningRequest(
                        tempInstaller, "2.1.0", "stable", "1.0.0",
                        "releases/stable/2.1.0/HitzQMS-Setup-v2.1.0-x64.exe",
                        new AuthenticodePublisherIdentity("CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK"),
                        UpdateClassification.Optional,
                        "release-key-prod-2026-v1",
                        seed,
                        RequireAuthenticodeVerification: true),
                    CancellationToken.None));

            Assert.Contains("RELEASE_AUTHENTICODE_FAILED", ex.Message, StringComparison.Ordinal);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(seed);
            if (File.Exists(tempInstaller)) File.Delete(tempInstaller);
        }
    }

    [Fact]
    public async Task ReleaseSigningService_Rejects_Pinned_Public_Key_Mismatch()
    {
        var tempInstaller = Path.Combine(Path.GetTempPath(), $"mismatch-{Guid.NewGuid():N}.exe");
        var seed = RandomNumberGenerator.GetBytes(32);
        var otherKey = new TestEd25519KeyPair();
        try
        {
            await File.WriteAllBytesAsync(tempInstaller, Encoding.UTF8.GetBytes("installer-bytes"));
            var signingService = new ReleaseSigningService(new ConfigurableAuthenticodeVerifier(), new FakeClock());

            var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                signingService.BuildAndSignManifestAsync(
                    new ReleaseSigningRequest(
                        tempInstaller, "2.1.0", "stable", "1.0.0",
                        "releases/stable/2.1.0/HitzQMS-Setup-v2.1.0-x64.exe",
                        new AuthenticodePublisherIdentity("CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK"),
                        UpdateClassification.Optional,
                        "release-key-prod-2026-v1",
                        seed,
                        PinnedPublicKeyBase64: otherKey.PublicKeyBase64,
                        RequireAuthenticodeVerification: true),
                    CancellationToken.None));

            Assert.Contains("SIGNING_KEY_PIN_MISMATCH", ex.Message, StringComparison.Ordinal);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(seed);
            if (File.Exists(tempInstaller)) File.Delete(tempInstaller);
        }
    }

    [Fact]
    public async Task ReleasePublisherClient_Handles_GitHub_Publishing_Failure_And_Rejects_Unauthorized_Publisher()
    {
        var serverState = new MockUpdateServerState();
        serverState.RegisterPublisher("github-release-pilot", "pub_tok_restricted_release_publisher_secret_9999");

        var tempInstaller = Path.Combine(Path.GetTempPath(), $"publish-{Guid.NewGuid():N}.exe");
        var seed = RandomNumberGenerator.GetBytes(32);
        try
        {
            await File.WriteAllBytesAsync(tempInstaller, Encoding.UTF8.GetBytes("signed-release-payload"));
            var signed = await new ReleaseSigningService(new ConfigurableAuthenticodeVerifier(), new FakeClock())
                .BuildAndSignManifestAsync(
                    new ReleaseSigningRequest(
                        tempInstaller, "2.2.0", "stable", "1.0.0",
                        "releases/stable/2.2.0/HitzQMS-Setup-v2.2.0-x64.exe",
                        new AuthenticodePublisherIdentity("CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK"),
                        UpdateClassification.Optional,
                        "release-key-prod-2026-v1",
                        seed),
                    CancellationToken.None);

            using var httpClient = new HttpClient(new MockUpdateHttpMessageHandler(serverState));
            var publisher = new ReleasePublisherClient(httpClient);

            // 1. Server returns HTTP 500 during GitHub publishing.
            serverState.PublishFailureStatusCode = HttpStatusCode.InternalServerError;
            var serverFail = await publisher.PublishAsync(
                new PublishReleaseRequest(
                    new Uri("https://mock-updates.hitzqms.invalid"),
                    "github-release-pilot",
                    "pub_tok_restricted_release_publisher_secret_9999",
                    signed,
                    "pilot",
                    0,
                    "release-manager"),
                CancellationToken.None);

            Assert.False(serverFail.Success);
            Assert.Equal("PUBLISH_HTTP_500", serverFail.ErrorCode);
            Assert.Empty(serverState.PublishedReleases);

            // 2. Unauthorized publisher token rejected (HTTP 403).
            serverState.PublishFailureStatusCode = null;
            var badAuth = await publisher.PublishAsync(
                new PublishReleaseRequest(
                    new Uri("https://mock-updates.hitzqms.invalid"),
                    "github-release-pilot",
                    "wrong_publisher_token_12345678901234567890",
                    signed,
                    "pilot",
                    0,
                    "unauthorized-actor"),
                CancellationToken.None);

            Assert.False(badAuth.Success);
            Assert.Equal("PUBLISH_HTTP_403", badAuth.ErrorCode);
            Assert.Empty(serverState.PublishedReleases);

            // 3. Valid restricted publisher succeeds for pilot stage.
            var ok = await publisher.PublishAsync(
                new PublishReleaseRequest(
                    new Uri("https://mock-updates.hitzqms.invalid"),
                    "github-release-pilot",
                    "pub_tok_restricted_release_publisher_secret_9999",
                    signed,
                    "pilot",
                    0,
                    "release-manager"),
                CancellationToken.None);

            Assert.True(ok.Success);
            Assert.Single(serverState.PublishedReleases);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(seed);
            if (File.Exists(tempInstaller)) File.Delete(tempInstaller);
        }
    }

    [Fact]
    public void ProductionConfigurationValidator_Enforces_Pinned_Public_Key_Https_System_And_Complete_Backup()
    {
        var badProd = new UpdaterOptions
        {
            UseMockHttpServices = false,
            UpdateApiBaseUrl = "http://insecure.example.com",
            EnforceSystemIdentity = false,
            RequireCompletePostgreSqlBackup = false,
            PinnedEd25519PublicKeys = new Dictionary<string, string>()
        };

        var errors = ProductionConfigurationValidator.Validate(badProd);
        Assert.Contains(errors, e => e.Contains("HTTPS", StringComparison.OrdinalIgnoreCase));
        Assert.Contains(errors, e => e.Contains("EnforceSystemIdentity", StringComparison.Ordinal));
        Assert.Contains(errors, e => e.Contains("RequireCompletePostgreSqlBackup", StringComparison.Ordinal));
        Assert.Contains(errors, e => e.Contains("pinned Ed25519", StringComparison.OrdinalIgnoreCase));

        var validKey = new TestEd25519KeyPair();
        var goodProd = new UpdaterOptions
        {
            UseMockHttpServices = false,
            UpdateApiBaseUrl = "https://approved-project.supabase.co",
            EnforceSystemIdentity = true,
            RequireCompletePostgreSqlBackup = true,
            PinnedEd25519PublicKeys = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                [validKey.KeyId] = validKey.PublicKeyBase64
            }
        };

        Assert.Empty(ProductionConfigurationValidator.Validate(goodProd));
    }
}
