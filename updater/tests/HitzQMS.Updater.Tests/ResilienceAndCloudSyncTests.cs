using HitzQMS.Updater.Core.Mocks;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Tests.Helpers;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class ResilienceAndCloudSyncTests
{
    [Fact]
    public async Task Handles_No_Internet_Connection_Gracefully_And_Records_Local_Attempt()
    {
        using var harness = new UpdaterTestHarness();
        harness.MockServerState.SimulateOffline = true;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedOfflineOrNetwork, result.Outcome);
        Assert.Equal("OFFLINE_OR_NETWORK_UNAVAILABLE", result.ErrorCode);
        Assert.False(result.RequiresRecovery);
        Assert.Empty(harness.ProcessRunner.Invocations);

        var attempts = await harness.AuditLog.ReadAllAsync(CancellationToken.None);
        Assert.Single(attempts);
        Assert.Equal(UpdateOutcome.FailedOfflineOrNetwork, attempts[0].Outcome);
    }

    [Fact]
    public async Task Continues_Operating_And_Installs_Update_When_Operational_Cloud_Sync_Is_Disabled()
    {
        // QMS_DISABLE_CLOUD_SYNC=1 in C:\ProgramData\HitzQMS\.env
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0", disableCloudSyncInEnv: true);
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, result.Outcome);
        Assert.Single(harness.ProcessRunner.Invocations);

        var attempts = await harness.AuditLog.ReadAllAsync(CancellationToken.None);
        Assert.Single(attempts);
        Assert.True(attempts[0].OperationalCloudSyncDisabled);
        Assert.Equal(UpdateOutcome.InstalledAndVerified, attempts[0].Outcome);
    }

    [Fact]
    public async Task Defers_When_Control_Plane_Denies_Authorization()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        harness.MockServerState.AuthorizeUpdates = false;
        harness.MockServerState.AuthorizationDenialCode = "BRANCH_ROLLOUT_HOLD";
        harness.MockServerState.AuthorizationDenialReason = "Branch is held for phased rollout.";

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedUnauthorized, result.Outcome);
        Assert.Equal("BRANCH_ROLLOUT_HOLD", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task M1_Mock_Handler_Strictly_Blocks_Accidental_Production_Supabase_Connections()
    {
        var state = new MockUpdateServerState();
        using var client = new HttpClient(new MockUpdateHttpMessageHandler(state));

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => client.GetAsync("https://abcdefghijklmnop.supabase.co/functions/v1/updater-manifest"));
        Assert.Contains("production Supabase", ex.Message, StringComparison.OrdinalIgnoreCase);
    }
}
