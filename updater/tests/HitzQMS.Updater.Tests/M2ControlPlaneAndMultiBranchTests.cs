using HitzQMS.Updater.Core.Mocks;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Tests.Helpers;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class M2ControlPlaneAndMultiBranchTests
{
    [Fact]
    public async Task Rejects_Expired_Signed_Download_Url_Before_Download_Starts()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.SignedUrlExpiresAtOverride = harness.Clock.UtcNow.AddMinutes(-2);

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedDownloadUrlExpired, result.Outcome);
        Assert.Equal("DOWNLOAD_URL_EXPIRED", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Rejects_Expired_Signed_Download_Url_Returned_By_Storage_Http_403()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.SimulateExpiredDownloadUrlOnStorage = true;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedDownloadUrlExpired, result.Outcome);
        Assert.Equal("DOWNLOAD_URL_EXPIRED", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
        Assert.Empty(Directory.GetFiles(harness.Options.StagingDirectory));
    }

    [Fact]
    public async Task Rejects_Invalid_Installation_Credentials_Http_401()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.RegisterInstallation(
            harness.DefaultCredential.InstallationId,
            "upd_tok_different_server_side_secret_value_0000001");

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedInvalidCredentials, result.Outcome);
        Assert.Equal("INVALID_INSTALLATION_CREDENTIAL", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Rejects_Revoked_Installation_Credential_Http_403()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.RegisterInstallation(
            harness.DefaultCredential.InstallationId,
            harness.DefaultCredential.UpdateToken,
            isRevoked: true);

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedInvalidCredentials, result.Outcome);
        Assert.Equal("INVALID_INSTALLATION_CREDENTIAL", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public void Mock_Server_Registry_Forbids_Shared_Credentials_Across_Installations()
    {
        var serverState = new MockUpdateServerState();
        const string sharedToken = "upd_tok_shared_secret_forbidden_across_branches_1234";
        serverState.RegisterInstallation("inst-branch-1", sharedToken);

        var ex = Assert.Throws<InvalidOperationException>(
            () => serverState.RegisterInstallation("inst-branch-2", sharedToken));
        Assert.Contains("SHARED_CREDENTIAL_FORBIDDEN", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Handles_Supabase_Unavailable_Http_503_Gracefully_Without_Touching_Database()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.SimulateServiceUnavailable = true;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedServiceUnavailable, result.Outcome);
        Assert.Equal("SUPABASE_UNAVAILABLE", result.ErrorCode);
        Assert.False(result.RequiresRecovery);
        Assert.Empty(harness.ProcessRunner.Invocations);
        Assert.True(File.Exists(Path.Combine(harness.QmsProgramDataDir, "pgdata", "PG_VERSION")));

        var attempts = await harness.AuditLog.ReadAllAsync(CancellationToken.None);
        Assert.Single(attempts);
        Assert.Equal(UpdateOutcome.FailedServiceUnavailable, attempts[0].Outcome);
    }

    [Fact]
    public async Task Supports_Multiple_Branch_Installations_With_Staged_Pilot_Limited_And_Stable_Rollouts()
    {
        using var pilotBranch = new UpdaterTestHarness(installedVersion: "2.0.0", disableCloudSyncInEnv: true);
        using var limitedBranch = new UpdaterTestHarness(installedVersion: "2.0.0", disableCloudSyncInEnv: false);
        using var stableBranch = new UpdaterTestHarness(installedVersion: "2.0.0", disableCloudSyncInEnv: true);

        // Share a single signing keypair and a single control-plane state across all 3 branch installations.
        var sharedKey = pilotBranch.SigningKeyPair;
        var sharedServer = pilotBranch.MockServerState;

        ConfigureBranchOnSharedServer(pilotBranch, sharedKey, sharedServer, "inst-branch-pilot", "upd_tok_unique_pilot_branch_credential_0001", "pilot", 5);
        ConfigureBranchOnSharedServer(limitedBranch, sharedKey, sharedServer, "inst-branch-limited", "upd_tok_unique_limited_branch_credential_0002", "limited", 15);
        ConfigureBranchOnSharedServer(stableBranch, sharedKey, sharedServer, "inst-branch-stable", "upd_tok_unique_stable_branch_credential_0003", "stable", 80);

        pilotBranch.SeedValidSignedRelease(releaseVersion: "2.1.0");

        // Stage 1: PILOT — only pilotBranch updates (even with QMS_DISABLE_CLOUD_SYNC=1!); limited & stable are deferred.
        sharedServer.CurrentRolloutStage = "pilot";
        sharedServer.CurrentRolloutPercentage = 0;

        var pilotR1 = await BuildWithSharedServer(pilotBranch, sharedServer).RunUpdateCycleAsync(CancellationToken.None);
        var limitedR1 = await BuildWithSharedServer(limitedBranch, sharedServer).RunUpdateCycleAsync(CancellationToken.None);
        var stableR1 = await BuildWithSharedServer(stableBranch, sharedServer).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, pilotR1.Outcome);
        Assert.Equal(UpdateOutcome.RejectedUnauthorized, limitedR1.Outcome);
        Assert.Equal("ROLLOUT_STAGE_NOT_ELIGIBLE", limitedR1.ErrorCode);
        Assert.Equal(UpdateOutcome.RejectedUnauthorized, stableR1.Outcome);
        Assert.Equal("ROLLOUT_STAGE_NOT_ELIGIBLE", stableR1.ErrorCode);

        // Stage 2: LIMITED (25%) — limitedBranch (bucket 15 < 25) now updates; stableBranch (bucket 80) stays held.
        sharedServer.CurrentRolloutStage = "limited";
        sharedServer.CurrentRolloutPercentage = 25;

        var limitedR2 = await BuildWithSharedServer(limitedBranch, sharedServer).RunUpdateCycleAsync(CancellationToken.None);
        var stableR2 = await BuildWithSharedServer(stableBranch, sharedServer).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, limitedR2.Outcome);
        Assert.Equal(UpdateOutcome.RejectedUnauthorized, stableR2.Outcome);

        // Stage 3: STABLE (100%) — stableBranch updates cleanly (with QMS_DISABLE_CLOUD_SYNC=1).
        sharedServer.CurrentRolloutStage = "stable";
        sharedServer.CurrentRolloutPercentage = 100;

        var stableR3 = await BuildWithSharedServer(stableBranch, sharedServer).RunUpdateCycleAsync(CancellationToken.None);
        Assert.Equal(UpdateOutcome.InstalledAndVerified, stableR3.Outcome);
    }

    private static void ConfigureBranchOnSharedServer(
        UpdaterTestHarness branch,
        TestEd25519KeyPair sharedKey,
        MockUpdateServerState sharedServer,
        string installationId,
        string token,
        string cohort,
        int bucket)
    {
        branch.Options.PinnedEd25519PublicKeys.Clear();
        branch.Options.PinnedEd25519PublicKeys[sharedKey.KeyId] = sharedKey.PublicKeyBase64;
        branch.CredentialStore.SaveCredentialAsync(
            new UpdaterCredential
            {
                InstallationId = installationId,
                UpdateToken = token,
                KeyScope = UpdaterCredential.RequiredScope
            },
            CancellationToken.None).GetAwaiter().GetResult();

        sharedServer.RegisterInstallation(installationId, token, "stable", cohort, bucket);
    }

    private static Core.Services.UpdateOrchestrator BuildWithSharedServer(UpdaterTestHarness branch, MockUpdateServerState sharedServer)
    {
        var optsWrapper = Microsoft.Extensions.Options.Options.Create(branch.Options);
        var controlPlaneClient = new HttpClient(new MockUpdateHttpMessageHandler(sharedServer));
        var localBackendClient = new HttpClient(branch.LocalBackendHandler);
        var identityGuard = new Core.Security.WindowsSystemIdentityGuard(() => branch.SimulatedSid);

        return new Core.Services.UpdateOrchestrator(
            optsWrapper,
            new Core.Services.InstalledVersionProvider(optsWrapper),
            new Core.Security.WindowsDpapiCredentialStore(optsWrapper, identityGuard),
            new Core.Services.HttpUpdateManifestClient(controlPlaneClient, optsWrapper),
            new Core.Security.Ed25519ManifestVerifier(optsWrapper, branch.Clock),
            new Core.Services.HttpInstallationAuthorizationClient(controlPlaneClient, optsWrapper),
            new Core.Services.HttpSignedDownloadUrlClient(controlPlaneClient, optsWrapper),
            new Core.Services.ProtectedStagingManager(optsWrapper, identityGuard),
            new Core.Services.HttpPackageDownloader(controlPlaneClient, optsWrapper),
            new Core.Security.Sha512PackageValidator(branch.AuthenticodeVerifier, optsWrapper),
            new Core.Services.QmsMaintenanceWindowDetector(localBackendClient, optsWrapper, branch.Clock),
            new Core.Services.SafetyInvariantsGuard(optsWrapper, branch.Clock, _ => branch.PostgreSqlServiceRunning),
            new Core.Services.SafeBackupOrchestrator(optsWrapper, branch.Clock),
            new Core.Services.SafeInstallerExecutor(branch.ProcessRunner, optsWrapper),
            new Core.Services.QmsHealthVerifier(
                localBackendClient,
                optsWrapper,
                branch.Clock,
                _ => branch.PostgreSqlServiceRunning,
                (_, _, _) => Task.FromResult(branch.PostgreSqlTcpReachable)),
            new Core.Services.HttpUpdateStatusReporter(controlPlaneClient, optsWrapper),
            branch.AuditLog,
            branch.Clock,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<Core.Services.UpdateOrchestrator>.Instance);
    }
}
