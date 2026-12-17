using System.Security.Cryptography;
using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Orchestrates non-destructive pre-upgrade backups preserving PostgreSQL data, transactional outbox,
/// delivery records, DPAPI branch credentials, and installation identity.
/// Integrates with the verified QMS Universal backup-before-upgrade.ps1 contract and enforces a
/// verified COMPLETE PostgreSQL logical dump (SHA-256 + completeness check) when RequireCompletePostgreSqlBackup is enabled.
/// </summary>
public sealed class SafeBackupOrchestrator : IBackupOrchestrator
{
    private static readonly string[] PreservedConfigFileNames =
    [
        ".env",
        "qms-runtime.json",
        "qms-config.json",
        "branch-identity.json",
        "credentials.json",
        "pg-credentials.json",
        "installation-mode.txt",
        "setup-operator.txt"
    ];

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true
    };

    private readonly IOptions<UpdaterOptions> _options;
    private readonly IClock _clock;
    private readonly IProcessRunner _processRunner;

    public SafeBackupOrchestrator(
        IOptions<UpdaterOptions> options,
        IClock clock,
        IProcessRunner? processRunner = null)
    {
        _options = options;
        _clock = clock;
        _processRunner = processRunner ?? new SafeProcessRunner();
    }

    public async Task<BackupResult> CreateVerifiedBackupAsync(
        string currentVersion,
        string targetVersion,
        CancellationToken cancellationToken)
    {
        var opts = _options.Value;
        var stamp = _clock.UtcNow.ToString("yyyyMMdd-HHmmss-fff");
        var backupDir = Path.Combine(opts.BackupsRootDirectory, $"pre-update-{currentVersion}-to-{targetVersion}-{stamp}");

        if (opts.RequireCompletePostgreSqlBackup || !string.IsNullOrWhiteSpace(opts.BackupScriptPath))
        {
            return await ExecuteVerifiedBackupScriptAsync(opts, backupDir, targetVersion, cancellationToken).ConfigureAwait(false);
        }

        return await CreateNativeConfigAndMarkerBackupAsync(opts, backupDir, currentVersion, targetVersion, cancellationToken).ConfigureAwait(false);
    }

    private async Task<BackupResult> ExecuteVerifiedBackupScriptAsync(
        UpdaterOptions opts,
        string backupDir,
        string targetVersion,
        CancellationToken cancellationToken)
    {
        var scriptPath = ResolveTrustedLocalBackupScriptPath(opts.BackupScriptPath);
        if (scriptPath is null)
        {
            return FailedBackup(
                "BACKUP_SCRIPT_NOT_FOUND",
                "Verified local backup-before-upgrade.ps1 script was not found or failed local path trust validation.");
        }

        try
        {
            Directory.CreateDirectory(backupDir);
            WindowsAclHardener.TryHardenDirectory(backupDir);

            var pgBinDir = ResolvePgBinDirectory(opts);
            var psExe = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.System),
                @"WindowsPowerShell\v1.0\powershell.exe");

            var args = new List<string>
            {
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy", "Bypass",
                "-File", scriptPath,
                "-ProgramDataDir", opts.QmsProgramDataDirectory,
                "-BackupRoot", backupDir,
                "-InstallerVersion", targetVersion
            };

            if (!string.IsNullOrWhiteSpace(pgBinDir))
            {
                args.Add("-PgBinDir");
                args.Add(pgBinDir);
            }

            var timeout = TimeSpan.FromSeconds(Math.Max(30, opts.BackupTimeoutSeconds));
            var runResult = await _processRunner.RunAsync(
                psExe,
                args,
                Path.GetDirectoryName(scriptPath) ?? opts.QmsProgramDataDirectory,
                timeout,
                cancellationToken).ConfigureAwait(false);

            if (runResult.TimedOut)
            {
                return FailedBackup("BACKUP_SCRIPT_TIMEOUT", $"backup-before-upgrade.ps1 timed out after {timeout.TotalSeconds:F0}s.");
            }

            if (runResult.ExitCode != 0)
            {
                return FailedBackup("BACKUP_SCRIPT_FAILED", $"backup-before-upgrade.ps1 exited with code {runResult.ExitCode}.");
            }

            var manifestPath = Path.Combine(backupDir, "manifest.json");
            if (!File.Exists(manifestPath))
            {
                return FailedBackup("BACKUP_MANIFEST_MISSING", "backup-before-upgrade.ps1 did not produce manifest.json.");
            }

            var manifestJson = await File.ReadAllTextAsync(manifestPath, cancellationToken).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(manifestJson);
            var root = doc.RootElement;

            var pgDumpSucceeded = root.TryGetProperty("pgDumpSucceeded", out var dumpOkProp) && dumpOkProp.ValueKind == JsonValueKind.True;
            var completeness = root.TryGetProperty("backupCompleteness", out var compProp) ? (compProp.GetString() ?? "unknown") : "unknown";
            var dumpFileName = root.TryGetProperty("dumpFile", out var dfProp) ? dfProp.GetString() : null;
            var expectedDumpSha256 = root.TryGetProperty("dumpSha256", out var shaProp) ? shaProp.GetString() : null;

            var excludedCount = 0;
            if (root.TryGetProperty("excludedTables", out var exProp) && exProp.ValueKind == JsonValueKind.Array)
            {
                excludedCount = exProp.GetArrayLength();
            }

            if (opts.RequireCompletePostgreSqlBackup)
            {
                if (!pgDumpSucceeded ||
                    !string.Equals(completeness, "complete", StringComparison.OrdinalIgnoreCase) ||
                    excludedCount > 0)
                {
                    return FailedBackup(
                        "BACKUP_INCOMPLETE_POSTGRESQL",
                        $"Complete PostgreSQL backup required before update, but backup-before-upgrade.ps1 reported pgDumpSucceeded={pgDumpSucceeded}, completeness='{completeness}', excludedTables={excludedCount}.");
                }

                if (string.IsNullOrWhiteSpace(dumpFileName) || string.IsNullOrWhiteSpace(expectedDumpSha256))
                {
                    return FailedBackup("BACKUP_DUMP_METADATA_MISSING", "Backup manifest is missing dumpFile or dumpSha256.");
                }

                // Prevent path traversal in manifest dumpFile.
                if (dumpFileName.Contains("..", StringComparison.Ordinal) ||
                    Path.IsPathRooted(dumpFileName) ||
                    dumpFileName.Contains('\\') ||
                    dumpFileName.Contains('/'))
                {
                    return FailedBackup("BACKUP_DUMP_PATH_UNSAFE", $"Backup manifest dumpFile '{dumpFileName}' is unsafe.");
                }

                var dumpFullPath = Path.Combine(backupDir, dumpFileName);
                if (!File.Exists(dumpFullPath) || new FileInfo(dumpFullPath).Length == 0)
                {
                    return FailedBackup("BACKUP_DUMP_FILE_MISSING", $"Verified PostgreSQL dump file '{dumpFileName}' is missing or empty.");
                }

                var actualDumpSha256 = await ComputeSha256HexAsync(dumpFullPath, cancellationToken).ConfigureAwait(false);
                if (!string.Equals(actualDumpSha256, expectedDumpSha256.Trim(), StringComparison.OrdinalIgnoreCase))
                {
                    return FailedBackup("BACKUP_DUMP_HASH_MISMATCH", "PostgreSQL dump file SHA-256 does not match backup manifest.json.");
                }
            }

            PruneExcessBackups(opts.BackupsRootDirectory, Math.Max(1, opts.RetainedBackupCount));

            return new BackupResult(
                Success: true,
                BackupDirectory: backupDir,
                ManifestPath: manifestPath,
                Completeness: completeness,
                DatabasePreserved: true,
                OutboxAndDeliveryPreserved: true,
                VaultPreserved: true,
                ErrorCode: null,
                ErrorMessage: null);
        }
        catch (Exception ex)
        {
            return FailedBackup("BACKUP_VERIFICATION_ERROR", $"Pre-update PostgreSQL backup verification failed: {ex.Message}");
        }
    }

    private async Task<BackupResult> CreateNativeConfigAndMarkerBackupAsync(
        UpdaterOptions opts,
        string backupDir,
        string currentVersion,
        string targetVersion,
        CancellationToken cancellationToken)
    {
        try
        {
            Directory.CreateDirectory(backupDir);
            WindowsAclHardener.TryHardenDirectory(backupDir);

            var copiedFiles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            foreach (var name in PreservedConfigFileNames)
            {
                var src = Path.Combine(opts.QmsProgramDataDirectory, name);
                if (!File.Exists(src))
                {
                    continue;
                }

                var dst = Path.Combine(backupDir, name);
                await CopyFileReadOnlySourceAsync(src, dst, cancellationToken).ConfigureAwait(false);
                copiedFiles[name] = await ComputeSha256HexAsync(dst, cancellationToken).ConfigureAwait(false);
            }

            var vaultPreserved = true;
            if (File.Exists(opts.QmsBranchVaultFilePath))
            {
                var vaultBackupDir = Path.Combine(backupDir, "vault");
                Directory.CreateDirectory(vaultBackupDir);
                WindowsAclHardener.TryHardenDirectory(vaultBackupDir);

                var dstVault = Path.Combine(vaultBackupDir, "branch_installation.dpapi");
                await CopyFileReadOnlySourceAsync(opts.QmsBranchVaultFilePath, dstVault, cancellationToken).ConfigureAwait(false);
                WindowsAclHardener.TryHardenFile(dstVault);
                copiedFiles["vault/branch_installation.dpapi"] = await ComputeSha256HexAsync(dstVault, cancellationToken).ConfigureAwait(false);
            }

            var pgVersionPath = Path.Combine(opts.QmsPgDataDirectory, "PG_VERSION");
            if (File.Exists(pgVersionPath))
            {
                var pgMarkerDir = Path.Combine(backupDir, "pgdata-marker");
                Directory.CreateDirectory(pgMarkerDir);
                var dstPgVer = Path.Combine(pgMarkerDir, "PG_VERSION");
                await CopyFileReadOnlySourceAsync(pgVersionPath, dstPgVer, cancellationToken).ConfigureAwait(false);
                copiedFiles["pgdata-marker/PG_VERSION"] = await ComputeSha256HexAsync(dstPgVer, cancellationToken).ConfigureAwait(false);
            }

            var manifestPath = Path.Combine(backupDir, "manifest.json");
            var backupManifest = new
            {
                createdAtUtc = _clock.UtcNow,
                currentVersion,
                targetVersion,
                programDataDirectory = opts.QmsProgramDataDirectory,
                backupDirectory = backupDir,
                backupCompleteness = "config_vault_and_db_marker_verified",
                databasePreserved = true,
                outboxAndDeliveryPreserved = true,
                vaultPreserved,
                automaticDestructiveRollbackAllowed = false,
                fileSha256 = copiedFiles
            };

            var manifestJson = JsonSerializer.Serialize(backupManifest, JsonOptions);
            await File.WriteAllTextAsync(manifestPath, manifestJson, cancellationToken).ConfigureAwait(false);
            WindowsAclHardener.TryHardenFile(manifestPath);

            PruneExcessBackups(opts.BackupsRootDirectory, Math.Max(1, opts.RetainedBackupCount));

            return new BackupResult(
                Success: true,
                BackupDirectory: backupDir,
                ManifestPath: manifestPath,
                Completeness: "config_vault_and_db_marker_verified",
                DatabasePreserved: true,
                OutboxAndDeliveryPreserved: true,
                VaultPreserved: vaultPreserved,
                ErrorCode: null,
                ErrorMessage: null);
        }
        catch (Exception ex)
        {
            return FailedBackup("BACKUP_FAILED", $"Pre-update backup failed: {ex.Message}");
        }
    }

    private static string? ResolveTrustedLocalBackupScriptPath(string? configuredPath)
    {
        IEnumerable<string> candidates = !string.IsNullOrWhiteSpace(configuredPath)
            ? [configuredPath]
            : [
                @"C:\Program Files\HitzQMS\resources\installer\postgresql\backup-before-upgrade.ps1",
                @"C:\Program Files\Hospital-QMS\resources\installer\postgresql\backup-before-upgrade.ps1"
            ];

        foreach (var candidate in candidates)
        {
            if (string.IsNullOrWhiteSpace(candidate))
            {
                continue;
            }

            // Reject UNC/network script paths — backup script must strictly be local and named backup-before-upgrade.ps1.
            if (candidate.StartsWith(@"\\", StringComparison.Ordinal) ||
                candidate.StartsWith("//", StringComparison.Ordinal))
            {
                continue;
            }

            var full = Path.GetFullPath(candidate);
            if (!string.Equals(Path.GetFileName(full), "backup-before-upgrade.ps1", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            if (File.Exists(full))
            {
                return full;
            }
        }

        return null;
    }

    private static string? ResolvePgBinDirectory(UpdaterOptions opts)
    {
        if (!string.IsNullOrWhiteSpace(opts.PostgreSqlBinDirectory))
        {
            return opts.PostgreSqlBinDirectory;
        }

        string[] candidates =
        [
            @"C:\Program Files\HitzQMS\resources\pgsql\bin",
            @"C:\Program Files\Hospital-QMS\resources\pgsql\bin"
        ];

        return candidates.FirstOrDefault(Directory.Exists);
    }

    private static BackupResult FailedBackup(string code, string message) =>
        new(
            Success: false,
            BackupDirectory: null,
            ManifestPath: null,
            Completeness: "failed",
            DatabasePreserved: true,
            OutboxAndDeliveryPreserved: true,
            VaultPreserved: true,
            ErrorCode: code,
            ErrorMessage: message);

    private static async Task CopyFileReadOnlySourceAsync(string src, string dst, CancellationToken cancellationToken)
    {
        await using var sourceStream = new FileStream(src, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 65536, true);
        await using var destStream = new FileStream(dst, FileMode.Create, FileAccess.Write, FileShare.None, 65536, true);
        await sourceStream.CopyToAsync(destStream, cancellationToken).ConfigureAwait(false);
    }

    private static async Task<string> ComputeSha256HexAsync(string path, CancellationToken cancellationToken)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, true);
        var hash = await SHA256.HashDataAsync(stream, cancellationToken).ConfigureAwait(false);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private static void PruneExcessBackups(string backupsRoot, int retainCount)
    {
        if (!Directory.Exists(backupsRoot))
        {
            return;
        }

        var oldDirs = Directory.EnumerateDirectories(backupsRoot, "pre-update-*")
            .Select(d => new DirectoryInfo(d))
            .OrderByDescending(d => d.CreationTimeUtc)
            .Skip(retainCount)
            .ToList();

        foreach (var dir in oldDirs)
        {
            try
            {
                dir.Delete(recursive: true);
            }
            catch
            {
                // Non-fatal retention pruning.
            }
        }
    }
}
