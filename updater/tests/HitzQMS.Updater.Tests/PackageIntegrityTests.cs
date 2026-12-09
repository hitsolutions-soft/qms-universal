using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.Tests.Helpers;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class PackageIntegrityTests
{
    [Fact]
    public async Task Rejects_Modified_Package_Sha512_Hash_And_Removes_Bad_Staged_Artifact()
    {
        using var harness = new UpdaterTestHarness();
        var originalBytes = harness.SeedValidSignedRelease();

        // Flip 1 byte in served artifact while keeping exact size identical.
        var tamperedBytes = (byte[])originalBytes.Clone();
        tamperedBytes[^1] ^= 0xFF;
        harness.MockServerState.ArtifactBytes = tamperedBytes;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedPackageIntegrity, result.Outcome);
        Assert.Equal("PACKAGE_SHA512_MISMATCH", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
        Assert.Empty(Directory.GetFiles(harness.Options.StagingDirectory));
    }

    [Fact]
    public async Task Rejects_Invalid_Authenticode_Publisher_Identity()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease(publisherSubject: "CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK");
        harness.AuthenticodeVerifier.SignerSubject = "CN=Unknown Untrusted Publisher, O=EvilCorp, C=XX";

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedAuthenticode, result.Outcome);
        Assert.Equal("AUTHENTICODE_PUBLISHER_MISMATCH", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
        Assert.Empty(Directory.GetFiles(harness.Options.StagingDirectory));
    }

    [Fact]
    public async Task Rejects_Invalid_Authenticode_Thumbprint_Pin()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease(
            publisherSubject: "CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK",
            publisherThumbprintSha256: new string('b', 64));
        harness.AuthenticodeVerifier.SignerThumbprintSha256 = new string('a', 64);

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedAuthenticode, result.Outcome);
        Assert.Equal("AUTHENTICODE_THUMBPRINT_MISMATCH", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public void Real_WindowsAuthenticodeVerifier_Rejects_Unsigned_Binary()
    {
        var tempFile = Path.Combine(Path.GetTempPath(), $"unsigned-hitzqms-{Guid.NewGuid():N}.exe");
        try
        {
            File.WriteAllBytes(tempFile, [0x4D, 0x5A, 0x90, 0x00, 0x01, 0x02, 0x03, 0x04]);
            var verifier = new WindowsAuthenticodeVerifier();
            var result = verifier.VerifyFile(
                tempFile,
                new AuthenticodePublisherIdentity("CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK"));

            Assert.False(result.IsValid);
            Assert.Equal("AUTHENTICODE_UNTRUSTED", result.FailureCode);
        }
        finally
        {
            if (File.Exists(tempFile)) File.Delete(tempFile);
        }
    }

    [Fact]
    public async Task Handles_Interrupted_Download_IOException_Without_Promoting_Partial_File()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.ThrowIoErrorMidDownload = true;
        harness.MockServerState.TruncateDownloadAfterBytes = 16;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedDownloadInterrupted, result.Outcome);
        Assert.Equal("DOWNLOAD_INTERRUPTED", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
        Assert.Empty(Directory.GetFiles(harness.Options.StagingDirectory));
    }

    [Fact]
    public async Task Handles_Truncated_Download_EOF_Without_Promoting_Partial_File()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.TruncateDownloadAfterBytes = 10;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedDownloadInterrupted, result.Outcome);
        Assert.Equal("DOWNLOAD_TRUNCATED", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
        Assert.Empty(Directory.GetFiles(harness.Options.StagingDirectory));
    }
}
