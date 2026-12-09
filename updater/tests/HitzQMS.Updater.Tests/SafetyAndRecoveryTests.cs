using System.Security.Cryptography;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Services;
using HitzQMS.Updater.Tests.Helpers;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class SafetyAndRecoveryTests
{
    [Fact]
    public async Task Preserves_Existing_Database_Outbox_Delivery_Records_And_DPAPI_Vault_Without_Stopping_PostgreSQL()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");

        var pgVersionPath = Path.Combine(harness.QmsProgramDataDir, "pgdata", "PG_VERSION");
        var outboxMarkerPath = Path.Combine(harness.QmsProgramDataDir, "pgdata", "sync_outbox.marker");
        var branchVaultPath = harness.Options.QmsBranchVaultFilePath;
        var credentialsPath = Path.Combine(harness.QmsProgramDataDir, "credentials.json");

        var beforeVaultHash = Sha256Hex(branchVaultPath);
        var beforeCredsHash = Sha256Hex(credentialsPath);
        var beforeOutboxHash = Sha256Hex(outboxMarkerPath);

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, result.Outcome);
        Assert.Equal("16", await File.ReadAllTextAsync(pgVersionPath));
        Assert.Equal(beforeVaultHash, Sha256Hex(branchVaultPath));
        Assert.Equal(beforeCredsHash, Sha256Hex(credentialsPath));
        Assert.Equal(beforeOutboxHash, Sha256Hex(outboxMarkerPath));

        // Verify verified backup and retained installer exist.
        Assert.NotNull(result.VerifiedBackupDirectory);
        Assert.True(File.Exists(Path.Combine(result.VerifiedBackupDirectory!, "manifest.json")));
        Assert.True(File.Exists(Path.Combine(result.VerifiedBackupDirectory!, "vault", "branch_installation.dpapi")));
        Assert.NotNull(result.RetainedPreviousInstallerPath);
        Assert.True(File.Exists(result.RetainedPreviousInstallerPath!));

        // Verify updater executed only the verified staged installer with /S and NEVER stopped PostgreSQL.
        Assert.Single(harness.ProcessRunner.Invocations);
        Assert.Equal(["/S"], harness.ProcessRunner.Invocations[0].Arguments);

        var attempts = await harness.AuditLog.ReadAllAsync(CancellationToken.None);
        Assert.Single(attempts);
        Assert.True(attempts[0].PostgreSqlPreserved);
        Assert.True(attempts[0].DatabasePreserved);
        Assert.True(attempts[0].VaultPreserved);
    }

    [Fact]
    public async Task Defers_Update_During_Active_Queue_Operations_Even_Inside_Maintenance_Window()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease(classification: UpdateClassification.Mandatory);
        harness.LocalBackendHandler.WaitingTickets = 3;
        harness.LocalBackendHandler.ActiveCounters = 2;

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.DeferredActiveQueue, result.Outcome);
        Assert.Equal("DEFERRED_ACTIVE_QUEUE", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Defers_Update_Outside_Configured_Maintenance_Window()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        // Set local time to 11:30 AM (outside default 01:00 - 05:00 window).
        harness.Clock.LocalNow = new DateTimeOffset(2026, 12, 9, 11, 30, 0, TimeSpan.FromHours(5));

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.DeferredMaintenanceWindow, result.Outcome);
        Assert.Equal("DEFERRED_OUTSIDE_MAINTENANCE_WINDOW", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Handles_Failed_Installer_Execution_Preserving_Database_Backup_And_Retained_Installer()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");
        harness.ProcessRunner.Handler = (_, _) => new ProcessExecutionResult(1603, false, string.Empty, "Simulated NSIS failure");

        var branchVaultBefore = await File.ReadAllBytesAsync(harness.Options.QmsBranchVaultFilePath);

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedInstallerExecution, result.Outcome);
        Assert.Equal("INSTALLER_NONZERO_EXIT", result.ErrorCode);
        Assert.True(result.RequiresRecovery);
        Assert.NotNull(result.VerifiedBackupDirectory);
        Assert.True(Directory.Exists(result.VerifiedBackupDirectory!));
        Assert.NotNull(result.RetainedPreviousInstallerPath);
        Assert.True(File.Exists(result.RetainedPreviousInstallerPath!));
        Assert.Equal(branchVaultBefore, await File.ReadAllBytesAsync(harness.Options.QmsBranchVaultFilePath));

        var persistedState = await new UpdaterStateStore(harness.Options.StateFilePath).LoadAsync(CancellationToken.None);
        Assert.True(persistedState.RecoveryPending);
        Assert.Equal(1, persistedState.ConsecutiveFailures);
        Assert.Equal(result.VerifiedBackupDirectory, persistedState.LastVerifiedBackupDirectory);
    }

    [Fact]
    public async Task Handles_Installer_Timeout_Without_Destructive_Database_Rollback()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");
        harness.ProcessRunner.Handler = (_, _) => new ProcessExecutionResult(-1, TimedOut: true, string.Empty, "Timed out");

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedInstallerExecution, result.Outcome);
        Assert.Equal("INSTALLER_TIMEOUT", result.ErrorCode);
        Assert.True(result.RequiresRecovery);
        Assert.True(File.Exists(Path.Combine(harness.QmsProgramDataDir, "pgdata", "PG_VERSION")));
        Assert.True(File.Exists(harness.Options.QmsBranchVaultFilePath));
    }

    [Fact]
    public async Task Recovers_Cleanly_On_Subsequent_Update_After_Previous_Failed_Update_And_Health_Failure()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");

        // Attempt 1: Installer succeeds, but post-install backend health fails (no destructive DB rollback!).
        harness.LocalBackendHandler.BackendHealthy = false;
        var failedAttempt = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedPostInstallHealthCheck, failedAttempt.Outcome);
        Assert.True(failedAttempt.RequiresRecovery);
        Assert.True(File.Exists(Path.Combine(harness.QmsProgramDataDir, "pgdata", "PG_VERSION")));
        Assert.True(File.Exists(Path.Combine(harness.QmsProgramDataDir, "pgdata", "sync_outbox.marker")));

        var stateAfterFailure = await new UpdaterStateStore(harness.Options.StateFilePath).LoadAsync(CancellationToken.None);
        Assert.True(stateAfterFailure.RecoveryPending);
        Assert.Equal(1, stateAfterFailure.ConsecutiveFailures);

        // Attempt 2: Fixed release 2.1.1 ships and backend health succeeds -> clean recovery!
        harness.LocalBackendHandler.BackendHealthy = true;
        harness.LocalBackendHandler.ReportedVersion = "2.1.1";
        harness.SeedValidSignedRelease(releaseVersion: "2.1.1");

        var recoveredAttempt = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, recoveredAttempt.Outcome);
        Assert.False(recoveredAttempt.RequiresRecovery);

        var stateAfterRecovery = await new UpdaterStateStore(harness.Options.StateFilePath).LoadAsync(CancellationToken.None);
        Assert.False(stateAfterRecovery.RecoveryPending);
        Assert.Equal(0, stateAfterRecovery.ConsecutiveFailures);
        Assert.Equal("2.1.1", stateAfterRecovery.LastInstalledVersion);

        // Both attempts must be recorded in local audit log.
        var attempts = await harness.AuditLog.ReadAllAsync(CancellationToken.None);
        Assert.Equal(2, attempts.Count);
        Assert.Equal(UpdateOutcome.FailedPostInstallHealthCheck, attempts[0].Outcome);
        Assert.Equal(UpdateOutcome.InstalledAndVerified, attempts[1].Outcome);
    }

    [Fact]
    public async Task SafeInstallerExecutor_Refuses_PowerShell_And_Shell_Binaries()
    {
        using var harness = new UpdaterTestHarness();
        Directory.CreateDirectory(harness.Options.StagingDirectory);

        var fakePs = Path.Combine(harness.Options.StagingDirectory, "powershell.exe");
        var fakeScript = Path.Combine(harness.Options.StagingDirectory, "remote-script.ps1");
        await File.WriteAllTextAsync(fakePs, "not-allowed");
        await File.WriteAllTextAsync(fakeScript, "Write-Host evil");

        var executor = new SafeInstallerExecutor(
            harness.ProcessRunner,
            Microsoft.Extensions.Options.Options.Create(harness.Options));

        var psResult = await executor.ExecuteVerifiedInstallerAsync(
            new InstallerExecutionRequest(fakePs, "2.1.0", "2.0.0", null, harness.Options.BackupsRootDirectory, TimeSpan.FromSeconds(10)),
            CancellationToken.None);

        var scriptResult = await executor.ExecuteVerifiedInstallerAsync(
            new InstallerExecutionRequest(fakeScript, "2.1.0", "2.0.0", null, harness.Options.BackupsRootDirectory, TimeSpan.FromSeconds(10)),
            CancellationToken.None);

        Assert.False(psResult.Success);
        Assert.Equal("INSTALLER_FORBIDDEN_BINARY", psResult.ErrorCode);
        Assert.False(scriptResult.Success);
        Assert.Equal("INSTALLER_FORBIDDEN_BINARY", scriptResult.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
    }

    private static string Sha256Hex(string path) =>
        Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();
}
