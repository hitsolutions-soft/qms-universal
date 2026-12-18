using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Services;
using HitzQMS.Updater.Tests.Helpers;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class M2BackupAndInstallerContractTests
{
    [Fact]
    public async Task BackupContract_Succeeds_Only_When_Complete_PostgreSql_Dump_And_Sha256_Are_Verified()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0", disableCloudSyncInEnv: true);
        var branchIdentityPath = Path.Combine(harness.QmsProgramDataDir, "branch-identity.json");
        await File.WriteAllTextAsync(branchIdentityPath, """{"branchCode":"IBCC-LHR-01","installationId":"inst-01"}""");

        var fakeScript = Path.Combine(harness.RootTempDir, "backup-before-upgrade.ps1");
        await File.WriteAllTextAsync(fakeScript, "# stub script");

        harness.Options.BackupScriptPath = fakeScript;
        harness.Options.RequireCompletePostgreSqlBackup = true;

        var backupRunner = new FakeProcessRunner
        {
            Handler = (_, args) =>
            {
                var backupRoot = ExtractArgValue(args, "-BackupRoot")!;
                var dumpPath = Path.Combine(backupRoot, "hospital_qms.pre-upgrade.sql");
                var sqlBytes = Encoding.UTF8.GetBytes("-- complete pg_dump including sync_outbox and head_office_sync_delivery\n");
                File.WriteAllBytes(dumpPath, sqlBytes);
                var dumpSha256 = Convert.ToHexString(SHA256.HashData(sqlBytes)).ToLowerInvariant();

                var manifest = JsonSerializer.Serialize(new
                {
                    pgDumpSucceeded = true,
                    backupCompleteness = "complete",
                    dumpFile = "hospital_qms.pre-upgrade.sql",
                    dumpSha256,
                    excludedTables = Array.Empty<string>()
                });
                File.WriteAllText(Path.Combine(backupRoot, "manifest.json"), manifest);
                return new ProcessExecutionResult(0, false, $"BACKUP_OK|{backupRoot}|dump=True|completeness=complete", string.Empty);
            }
        };

        var orchestrator = new SafeBackupOrchestrator(
            Microsoft.Extensions.Options.Options.Create(harness.Options),
            harness.Clock,
            backupRunner);

        var result = await orchestrator.CreateVerifiedBackupAsync("2.0.0", "2.1.0", CancellationToken.None);

        Assert.True(result.Success);
        Assert.Equal("complete", result.Completeness);
        Assert.True(result.DatabasePreserved);
        Assert.True(result.OutboxAndDeliveryPreserved);
        Assert.True(result.VaultPreserved);
        Assert.True(File.Exists(branchIdentityPath));
        Assert.True(File.Exists(harness.Options.QmsBranchVaultFilePath));
        Assert.True(File.Exists(Path.Combine(harness.QmsProgramDataDir, "pgdata", "sync_outbox.marker")));
    }

    [Fact]
    public async Task BackupContract_Blocks_Update_When_PostgreSql_Backup_Is_Partial_Or_Incomplete()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();

        var fakeScript = Path.Combine(harness.RootTempDir, "backup-before-upgrade.ps1");
        await File.WriteAllTextAsync(fakeScript, "# stub script");

        harness.Options.BackupScriptPath = fakeScript;
        harness.Options.RequireCompletePostgreSqlBackup = true;

        var backupRunner = new FakeProcessRunner
        {
            Handler = (_, args) =>
            {
                var backupRoot = ExtractArgValue(args, "-BackupRoot")!;
                var dumpPath = Path.Combine(backupRoot, "hospital_qms.pre-upgrade.partial.sql");
                var sqlBytes = Encoding.UTF8.GetBytes("-- partial dump\n");
                File.WriteAllBytes(dumpPath, sqlBytes);
                var manifest = JsonSerializer.Serialize(new
                {
                    pgDumpSucceeded = true,
                    backupCompleteness = "partial_excluding_superuser_override_tables",
                    dumpFile = "hospital_qms.pre-upgrade.partial.sql",
                    dumpSha256 = Convert.ToHexString(SHA256.HashData(sqlBytes)).ToLowerInvariant(),
                    excludedTables = new[] { "public.qms_supervisor_override_keys" }
                });
                File.WriteAllText(Path.Combine(backupRoot, "manifest.json"), manifest);
                return new ProcessExecutionResult(0, false, $"BACKUP_OK|{backupRoot}|dump=True|completeness=partial_excluding_superuser_override_tables", string.Empty);
            }
        };

        var backupOrchestrator = new SafeBackupOrchestrator(
            Microsoft.Extensions.Options.Options.Create(harness.Options),
            harness.Clock,
            backupRunner);

        var backupResult = await backupOrchestrator.CreateVerifiedBackupAsync("2.0.0", "2.1.0", CancellationToken.None);

        Assert.False(backupResult.Success);
        Assert.Equal("BACKUP_INCOMPLETE_POSTGRESQL", backupResult.ErrorCode);
    }

    [Fact]
    public async Task BackupContract_Blocks_Update_When_Backup_Dump_Hash_Is_Tampered_Or_Script_Fails()
    {
        using var harness = new UpdaterTestHarness();
        var fakeScript = Path.Combine(harness.RootTempDir, "backup-before-upgrade.ps1");
        await File.WriteAllTextAsync(fakeScript, "# stub script");
        harness.Options.BackupScriptPath = fakeScript;
        harness.Options.RequireCompletePostgreSqlBackup = true;

        // Case 1: Tampered dump SHA-256
        var tamperedRunner = new FakeProcessRunner
        {
            Handler = (_, args) =>
            {
                var backupRoot = ExtractArgValue(args, "-BackupRoot")!;
                File.WriteAllText(Path.Combine(backupRoot, "hospital_qms.pre-upgrade.sql"), "-- sql");
                var manifest = JsonSerializer.Serialize(new
                {
                    pgDumpSucceeded = true,
                    backupCompleteness = "complete",
                    dumpFile = "hospital_qms.pre-upgrade.sql",
                    dumpSha256 = new string('0', 64),
                    excludedTables = Array.Empty<string>()
                });
                File.WriteAllText(Path.Combine(backupRoot, "manifest.json"), manifest);
                return new ProcessExecutionResult(0, false, "BACKUP_OK", string.Empty);
            }
        };

        var tamperedRes = await new SafeBackupOrchestrator(
            Microsoft.Extensions.Options.Options.Create(harness.Options),
            harness.Clock,
            tamperedRunner).CreateVerifiedBackupAsync("2.0.0", "2.1.0", CancellationToken.None);

        Assert.False(tamperedRes.Success);
        Assert.Equal("BACKUP_DUMP_HASH_MISMATCH", tamperedRes.ErrorCode);

        // Case 2: Non-zero script exit
        var failRunner = new FakeProcessRunner
        {
            Handler = (_, _) => new ProcessExecutionResult(2, false, string.Empty, "pg_dump connection failed")
        };

        var failRes = await new SafeBackupOrchestrator(
            Microsoft.Extensions.Options.Options.Create(harness.Options),
            harness.Clock,
            failRunner).CreateVerifiedBackupAsync("2.0.0", "2.1.0", CancellationToken.None);

        Assert.False(failRes.Success);
        Assert.Equal("BACKUP_SCRIPT_FAILED", failRes.ErrorCode);
    }

    [Fact]
    public async Task EndToEnd_Orchestrator_Aborts_Before_Installer_When_Backup_Fails()
    {
        using var harness = new UpdaterTestHarness();
        harness.SeedValidSignedRelease();
        // Require complete PostgreSQL backup with an intentionally missing script path -> fails before installer runs.
        harness.Options.RequireCompletePostgreSqlBackup = true;
        harness.Options.BackupScriptPath = Path.Combine(harness.RootTempDir, "nonexistent", "backup-before-upgrade.ps1");

        var result = await harness.BuildOrchestrator().RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedBackup, result.Outcome);
        Assert.Equal("BACKUP_SCRIPT_NOT_FOUND", result.ErrorCode);
        Assert.Empty(harness.ProcessRunner.Invocations);
        Assert.True(File.Exists(Path.Combine(harness.QmsProgramDataDir, "pgdata", "PG_VERSION")));
        Assert.True(File.Exists(harness.Options.QmsBranchVaultFilePath));
    }

    [Fact]
    public void Nsis_Workflows_And_Supabase_Artifacts_Enforce_M2_Security_And_Safety_Invariants()
    {
        var repoRoot = FindRepoRoot();

        // 1. Verify Supabase migration defines private bucket, hashed credentials, and RLS.
        var migrationSql = File.ReadAllText(Path.Combine(
            repoRoot, "updater", "supabase", "migrations", "20261209000001_updater_infrastructure.sql"));
        Assert.Contains("qms-universal-releases", migrationSql, StringComparison.Ordinal);
        Assert.Contains("credential_sha256 TEXT NOT NULL UNIQUE", migrationSql, StringComparison.Ordinal);
        Assert.Contains("ENABLE ROW LEVEL SECURITY", migrationSql, StringComparison.Ordinal);

        // 2. Verify GitHub Actions release pipeline never auto-installs on normal Git push.
        var releaseWorkflow = File.ReadAllText(Path.Combine(repoRoot, ".github", "workflows", "qms-release-pipeline.yml"));
        Assert.Contains("workflow_dispatch:", releaseWorkflow, StringComparison.Ordinal);
        Assert.DoesNotContain("\n  push:", releaseWorkflow, StringComparison.Ordinal);
        Assert.Contains("environment: release-pilot", releaseWorkflow, StringComparison.Ordinal);
        Assert.Contains("environment: release-stable", releaseWorkflow, StringComparison.Ordinal);
        // Two approval-gated stages since updates moved to GitHub Releases: release-pilot -> release-stable.
        // Stable promotion must follow the pilot publish, and the signing seed lives only in release-pilot.
        Assert.DoesNotContain("environment: release-limited", releaseWorkflow, StringComparison.Ordinal);
        Assert.Contains("needs: publish-pilot", releaseWorkflow, StringComparison.Ordinal);
        var signingSecretUses = System.Text.RegularExpressions.Regex.Matches(
            releaseWorkflow, @"secrets\.HITZQMS_ED25519_PRIVATE_KEY_B64").Count;
        Assert.True(signingSecretUses > 0, "release workflow must sign manifests with the Ed25519 seed");
        var signingJobStart = releaseWorkflow.IndexOf("  build-sign-installer-and-manifest:", StringComparison.Ordinal);
        var signingJobEnd = releaseWorkflow.IndexOf("  publish-pilot:", StringComparison.Ordinal);
        Assert.True(signingJobStart >= 0 && signingJobEnd > signingJobStart, "signing job must precede publish-pilot");
        var signingJob = releaseWorkflow.Substring(signingJobStart, signingJobEnd - signingJobStart);
        Assert.Contains("environment: release-pilot", signingJob, StringComparison.Ordinal);
        Assert.Equal(signingSecretUses, System.Text.RegularExpressions.Regex.Matches(
            signingJob, @"secrets\.HITZQMS_ED25519_PRIVATE_KEY_B64").Count);

        // 3. Verify NSIS hooks & updater provisioning script remain strictly universal and run under SYSTEM.
        var nsisUpdaterHooks = File.ReadAllText(Path.Combine(repoRoot, "installer", "nsis", "updater-hooks.nsh"));
        var installUpdaterPs = File.ReadAllText(Path.Combine(repoRoot, "installer", "updater", "install-updater-service.ps1"));
        Assert.Contains("HitzQMS-Updater", nsisUpdaterHooks, StringComparison.Ordinal);
        Assert.Contains("LocalSystem", installUpdaterPs, StringComparison.Ordinal);
        Assert.Contains("QMS_DISABLE_CLOUD_SYNC", installUpdaterPs, StringComparison.Ordinal);
        Assert.DoesNotContain("IBCC", nsisUpdaterHooks, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Lahore", nsisUpdaterHooks, StringComparison.OrdinalIgnoreCase);
    }

    private static string? ExtractArgValue(IReadOnlyList<string> args, string flag)
    {
        for (var i = 0; i < args.Count - 1; i++)
        {
            if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase))
            {
                return args[i + 1];
            }
        }
        return null;
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "package.json")) &&
                Directory.Exists(Path.Combine(dir.FullName, "updater")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        throw new DirectoryNotFoundException("Could not locate repository root.");
    }
}
