using System.Text;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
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
