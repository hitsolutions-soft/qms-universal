using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.Core.Services;
using HitzQMS.Updater.Tests.Helpers;
using Microsoft.Extensions.Options;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class ManifestVerificationTests
{
    [Fact]
    public async Task Rejects_Manifest_With_Invalid_Detached_Ed25519_Signature()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();

        // Corrupt a single bit of the detached Ed25519 signature.
        var tamperedSig = (byte[])harness.MockServerState.LatestManifestSignatureBytes!.Clone();
        tamperedSig[0] ^= 0x01;
        harness.MockServerState.LatestManifestSignatureBytes = tamperedSig;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedInvalidManifestSignature, result.Outcome);
        Assert.Equal("MANIFEST_SIGNATURE_INVALID", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);

        var attempts = await harness.AuditLog.ReadAllAsync(CancellationToken.None);
        Assert.Single(attempts);
        Assert.Equal(UpdateOutcome.RejectedInvalidManifestSignature, attempts[0].Outcome);
    }

    [Fact]
    public async Task Rejects_Manifest_When_Raw_Bytes_Are_Modified_After_Signing()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();

        // Append a single trailing space to the signed JSON bytes — detached signature over exact bytes must fail.
        var original = harness.MockServerState.LatestManifestRawBytes!;
        var mutated = new byte[original.Length + 1];
        Buffer.BlockCopy(original, 0, mutated, 0, original.Length);
        mutated[^1] = (byte)' ';
        harness.MockServerState.LatestManifestRawBytes = mutated;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedInvalidManifestSignature, result.Outcome);
        Assert.Equal("MANIFEST_SIGNATURE_INVALID", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Rejects_Manifest_Signed_By_Unpinned_Private_Key()
    {
        using var harness = new UpdaterTestHarness();
        var rogueKey = new TestEd25519KeyPair("rogue-key");
        var packageBytes = Encoding.UTF8.GetBytes("rogue-installer");
        var (raw, sig, _) = TestEd25519KeyPair.CreateSignedManifest(
            rogueKey,
            packageBytes,
            harness.Clock.UtcNow.AddMinutes(-5));

        harness.MockServerState.LatestManifestRawBytes = raw;
        harness.MockServerState.LatestManifestSignatureBytes = sig;
        harness.MockServerState.LatestManifestKeyId = harness.SigningKeyPair.KeyId; // Claims pinned keyId with rogue signature

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedInvalidManifestSignature, result.Outcome);
        Assert.Equal("MANIFEST_SIGNATURE_INVALID", result.ErrorCode);
    }

    [Fact]
    public async Task Rejects_Manifest_With_Unknown_KeyId()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.LatestManifestKeyId = "untrusted-key-id";

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedInvalidManifestSignature, result.Outcome);
        Assert.Equal("MANIFEST_UNKNOWN_KEY_ID", result.ErrorCode);
    }

    [Fact]
    public async Task Rejects_Old_Downgrade_Version()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.2.0");
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedUnsupportedVersion, result.Outcome);
        Assert.Equal("DOWNGRADE_REJECTED", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Returns_UpToDate_When_Release_Matches_Installed_Version()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.1.0");
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.UpToDate, result.Outcome);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Rejects_Manifest_When_Current_Updater_Version_Is_Below_MinimumUpdaterVersion()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0", updaterVersion: "1.0.0");
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0", minimumUpdaterVersion: "1.5.0");

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedUnsupportedVersion, result.Outcome);
        Assert.Equal("UPDATER_VERSION_UNSUPPORTED", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Rejects_Manifest_With_Path_Traversal_In_PackagePath()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease(packagePath: "../../../Windows/System32/evil.exe");

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedManifestValidation, result.Outcome);
        Assert.Equal("MANIFEST_SCHEMA_INVALID", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Accepts_Legacy_V1_Manifest_Json_Without_MaxSupportedMigration_Field()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        var packageBytes = Encoding.UTF8.GetBytes("LEGACY-V1-SIGNED-INSTALLER-PAYLOAD");
        var sha512 = Convert.ToHexString(SHA512.HashData(packageBytes)).ToLowerInvariant();

        // Construct exact legacy v1.0 manifest JSON omitting optional maxSupportedMigration completely.
        var legacyJson = JsonSerializer.Serialize(new
        {
            schemaVersion = "1.0",
            productId = ReleaseManifest.UniversalProductId,
            releaseVersion = "2.1.0",
            releaseChannel = "stable",
            minimumUpdaterVersion = "1.0.0",
            packagePath = "releases/stable/2.1.0/HitzQMS-Setup-v2.1.0-x64.exe",
            sha512,
            packageSizeBytes = packageBytes.LongLength,
            authenticodePublisher = new { subjectName = "CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK" },
            releaseTimestampUtc = harness.Clock.UtcNow.AddMinutes(-5),
            classification = "Optional"
        });
        Assert.DoesNotContain("maxSupportedMigration", legacyJson, StringComparison.OrdinalIgnoreCase);

        var rawBytes = Encoding.UTF8.GetBytes(legacyJson);
        harness.MockServerState.LatestManifestRawBytes = rawBytes;
        harness.MockServerState.LatestManifestSignatureBytes = harness.SigningKeyPair.Sign(rawBytes);
        harness.MockServerState.LatestManifestKeyId = harness.SigningKeyPair.KeyId;
        harness.MockServerState.ArtifactBytes = packageBytes;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, result.Outcome);
        Assert.Single(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Rejects_Manifest_With_NonPositive_MaxSupportedMigration()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0", maxSupportedMigration: 0);

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedManifestValidation, result.Outcome);
        Assert.Equal("MANIFEST_SCHEMA_INVALID", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Rejects_Release_When_MaxSupportedMigration_Is_Below_Database_Highest_Applied_Migration()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        await File.WriteAllTextAsync(
            harness.Options.QmsRuntimeConfigPath,
            JsonSerializer.Serialize(new
            {
                role = "server",
                version = "2.0.0",
                highestAppliedMigrationNumber = 55,
                highestAppliedMigration = "055_sync_watermark_reconciliation.sql"
            }));

        // Semver 2.1.0 > 2.0.0, but target binary only supports up to migration #53 while local DB is at #55.
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0", maxSupportedMigration: 53);

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedUnsupportedVersion, result.Outcome);
        Assert.Equal("SCHEMA_DOWNGRADE_REJECTED", result.ErrorCode);
        Assert.Contains("53", result.Message, StringComparison.Ordinal);
        Assert.Contains("55", result.Message, StringComparison.Ordinal);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Allows_Release_When_MaxSupportedMigration_Covers_Database_Highest_Applied_Migration()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        await File.WriteAllTextAsync(
            harness.Options.QmsRuntimeConfigPath,
            JsonSerializer.Serialize(new
            {
                role = "server",
                version = "2.0.0",
                highestAppliedMigrationNumber = 55,
                highestAppliedMigration = "055_sync_watermark_reconciliation.sql"
            }));

        harness.SeedValidSignedRelease(releaseVersion: "2.1.0", maxSupportedMigration: 55);

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, result.Outcome);
        Assert.Single(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task InstalledVersionProvider_Reads_Schema_Marker_Only_When_PgData_Exists()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        await File.WriteAllTextAsync(
            harness.Options.QmsRuntimeConfigPath,
            JsonSerializer.Serialize(new
            {
                role = "server",
                version = "2.0.0",
                highestAppliedMigrationNumber = 55,
                highestAppliedMigration = "055_sync_watermark_reconciliation.sql"
            }));

        var provider = new InstalledVersionProvider(Microsoft.Extensions.Options.Options.Create(harness.Options));

        // With pgdata/PG_VERSION present (seeded by harness), schema marker is populated.
        var withPgData = await provider.GetInstalledInfoAsync(CancellationToken.None);
        Assert.Equal(55, withPgData.HighestAppliedMigrationNumber);
        Assert.Equal("055_sync_watermark_reconciliation.sql", withPgData.HighestAppliedMigration);

        // When pgdata/PG_VERSION is absent, stale runtime JSON marker must be ignored.
        File.Delete(Path.Combine(harness.Options.QmsPgDataDirectory, "PG_VERSION"));
        var withoutPgData = await provider.GetInstalledInfoAsync(CancellationToken.None);
        Assert.Null(withoutPgData.HighestAppliedMigrationNumber);
        Assert.Null(withoutPgData.HighestAppliedMigration);
    }

    [Fact]
    public async Task QmsHealthVerifier_Detects_Incompatible_Schema_And_Unready_Migrations()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        var opts = Microsoft.Extensions.Options.Options.Create(harness.Options);

        // Case 1: Backend returns HTTP 503 with status='incompatible_schema' -> immediate SCHEMA_INCOMPATIBLE.
        harness.LocalBackendHandler.HealthStatusOverride = "incompatible_schema";
        var verifier = new QmsHealthVerifier(
            new HttpClient(harness.LocalBackendHandler),
            opts,
            harness.Clock,
            _ => true,
            (_, _, _) => Task.FromResult(true));

        var incompatibleRes = await verifier.VerifyPostInstallHealthAsync("2.1.0", TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(incompatibleRes.IsHealthy);
        Assert.Equal("SCHEMA_INCOMPATIBLE", incompatibleRes.FailureCode);

        // Case 2: Backend returns HTTP 200 but migrationsReady=false -> must NOT report healthy.
        harness.LocalBackendHandler.HealthStatusOverride = "ok";
        harness.LocalBackendHandler.MigrationsReady = false;
        var migratingRes = await verifier.VerifyPostInstallHealthAsync("2.1.0", TimeSpan.FromSeconds(1), CancellationToken.None);
        Assert.False(migratingRes.IsHealthy);
        Assert.Contains("migrations", migratingRes.FailureReason ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        // Case 3: Backend returns HTTP 200 with migrationsReady=true -> healthy!
        harness.LocalBackendHandler.MigrationsReady = true;
        var healthyRes = await verifier.VerifyPostInstallHealthAsync("2.1.0", TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.True(healthyRes.IsHealthy);
    }

    [Fact]
    public void Signed_Test_Manifest_Uses_Injected_Test_Clock_And_Passes_Timestamp_Validation()
    {
        using var harness = new UpdaterTestHarness();
        // Use a deterministic clock years away from real wall-clock time so any accidental
        // DateTimeOffset.UtcNow usage in test manifest generation immediately fails validation.
        var fixedUtcNow = new DateTimeOffset(2020, 1, 15, 2, 30, 0, TimeSpan.Zero);
        harness.Clock.UtcNow = fixedUtcNow;
        harness.Clock.LocalNow = fixedUtcNow.ToOffset(TimeSpan.FromHours(5));

        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");

        var verifier = new Ed25519ManifestVerifier(Options.Create(harness.Options), harness.Clock);
        var envelope = new SignedManifestEnvelope(
            harness.MockServerState.LatestManifestRawBytes!,
            harness.MockServerState.LatestManifestSignatureBytes!,
            harness.MockServerState.LatestManifestKeyId,
            "https://mock-updates.hitzqms.invalid/functions/v1/updater-manifest");

        var validResult = verifier.VerifyAndParse(
            envelope,
            ReleaseManifest.UniversalProductId,
            "stable",
            harness.Options.MaxPackageSizeBytes);

        Assert.True(validResult.IsValid, validResult.FailureReason);
        Assert.NotNull(validResult.Manifest);
        Assert.Equal(fixedUtcNow.AddMinutes(-5), validResult.Manifest!.ReleaseTimestampUtc);

        // Confirm the production 24-hour future-timestamp restriction remains enforced.
        var (futureRaw, futureSig, _) = TestEd25519KeyPair.CreateSignedManifest(
            harness.SigningKeyPair,
            Encoding.UTF8.GetBytes("future-timestamp-installer"),
            fixedUtcNow.AddHours(25));
        var futureEnvelope = new SignedManifestEnvelope(
            futureRaw,
            futureSig,
            harness.SigningKeyPair.KeyId,
            "https://mock-updates.hitzqms.invalid/functions/v1/updater-manifest");

        var futureResult = verifier.VerifyAndParse(
            futureEnvelope,
            ReleaseManifest.UniversalProductId,
            "stable",
            harness.Options.MaxPackageSizeBytes);

        Assert.False(futureResult.IsValid);
        Assert.Equal("MANIFEST_SCHEMA_INVALID", futureResult.FailureCode);
    }
}
