using System.Text.Json.Serialization;
using HitzQMS.Updater.Core.Models;

namespace HitzQMS.Updater.Core.Configuration;

/// <summary>
/// Protected updater configuration rooted by default under C:\ProgramData\HitzQMS\updater.
/// </summary>
public sealed class UpdaterOptions
{
    public const string SectionName = "Updater";
    public const string WindowsServiceName = "HitzQMS-Updater";
    public const string DefaultQmsProgramDataDirectory = @"C:\ProgramData\HitzQMS";
    public const string DefaultUpdaterRootDirectory = @"C:\ProgramData\HitzQMS\updater";
    public const string DefaultPostgreSqlServiceName = "HitzQMS-PostgreSQL";
    public const int DefaultBackendPort = 5200;
    public const int DefaultPostgreSqlPort = 5435;

    public string ProductId { get; set; } = ReleaseManifest.UniversalProductId;
    public string UpdateChannel { get; set; } = "stable";
    public string UpdaterVersion { get; set; } = "1.0.0";

    /// <summary>
    /// Root directory for protected updater config, DPAPI credential vault, staging, retained installers, and audit logs.
    /// Defaults to C:\ProgramData\HitzQMS\updater.
    /// </summary>
    public string UpdaterRootDirectory { get; set; } = DefaultUpdaterRootDirectory;

    /// <summary>
    /// Root directory for the QMS Universal runtime (read-only/non-destructive backup access only).
    /// Defaults to C:\ProgramData\HitzQMS.
    /// </summary>
    public string QmsProgramDataDirectory { get; set; } = DefaultQmsProgramDataDirectory;

    /// <summary>
    /// Base polling interval between update checks.
    /// </summary>
    public int PollingIntervalMinutes { get; set; } = 60;

    /// <summary>
    /// Symmetric jitter ratio applied to polling interval (e.g., 0.20 = +/-20% cryptographic jitter).
    /// </summary>
    public double PollingJitterRatio { get; set; } = 0.20;

    /// <summary>
    /// Delay before first check after service startup (seconds) with jitter.
    /// </summary>
    public int InitialStartupDelaySeconds { get; set; } = 30;

    /// <summary>
    /// Enforces NT AUTHORITY\SYSTEM (S-1-5-18) ownership for DPAPI credential vault and protected directories.
    /// Set true in production Windows Service; can be set false only in isolated tests/dev harnesses.
    /// </summary>
    public bool EnforceSystemIdentity { get; set; } = true;

    /// <summary>
    /// When true, uses mock HTTP services and never connects to production Supabase.
    /// M1 defaults to true.
    /// </summary>
    public bool UseMockHttpServices { get; set; } = true;

    /// <summary>
    /// Placeholder base URI for the future Supabase Edge Functions gateway (mocked in M1).
    /// </summary>
    public string UpdateApiBaseUrl { get; set; } = "https://mock-updates.hitzqms.invalid";

    /// <summary>
    /// Where releases come from: "ControlPlane" (Supabase Edge Functions at UpdateApiBaseUrl) or
    /// "GitHubReleases" (signed manifests and installers attached to releases of GitHubRepository;
    /// no account or server is needed, and the Ed25519, SHA-512 and Authenticode checks are unchanged).
    /// </summary>
    public string UpdateSource { get; set; } = UpdateSources.ControlPlane;

    /// <summary>GitHub repository ("owner/name") whose releases carry the updates, when UpdateSource is GitHubReleases.</summary>
    public string GitHubRepository { get; set; } = string.Empty;

    /// <summary>GitHub REST API base URL (overridable for GitHub Enterprise and tests).</summary>
    public string GitHubApiBaseUrl { get; set; } = "https://api.github.com";

    /// <summary>
    /// Require a valid Windows Authenticode signature from the manifest's publisher on the installer.
    /// Set false only while no code-signing certificate exists: the installer must still match the
    /// SHA-512 and size inside the Ed25519-signed manifest, so it cannot be swapped or altered.
    /// </summary>
    public bool RequireAuthenticodeSignature { get; set; } = true;

    [JsonIgnore]
    public bool UsesGitHubReleases =>
        string.Equals(UpdateSource, UpdateSources.GitHubReleases, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Local QMS backend base URL (overridden dynamically by qms-runtime.json serverPort when present).
    /// </summary>
    public string LocalBackendBaseUrl { get; set; } = $"http://127.0.0.1:{DefaultBackendPort}";

    public string PostgreSqlServiceName { get; set; } = DefaultPostgreSqlServiceName;
    public string PostgreSqlHost { get; set; } = "127.0.0.1";
    public int PostgreSqlPort { get; set; } = DefaultPostgreSqlPort;

    /// <summary>
    /// Pinned Ed25519 public keys (KeyId -> Base64-encoded 32-byte raw Ed25519 public key).
    /// Private keys must NEVER appear in configuration, repository, installer, or branch hosts.
    /// </summary>
    public Dictionary<string, string> PinnedEd25519PublicKeys { get; set; } = new(StringComparer.Ordinal);

    /// <summary>
    /// Maximum allowed installer package size in bytes (default 1 GiB).
    /// </summary>
    public long MaxPackageSizeBytes { get; set; } = 1024L * 1024L * 1024L;

    /// <summary>
    /// Number of verified previous installers retained for safe recovery.
    /// </summary>
    public int RetainedInstallerCount { get; set; } = 2;

    /// <summary>
    /// Number of verified pre-upgrade backups retained.
    /// </summary>
    public int RetainedBackupCount { get; set; } = 5;

    /// <summary>
    /// Installer execution timeout in seconds.
    /// </summary>
    public int InstallerTimeoutSeconds { get; set; } = 600;

    /// <summary>
    /// Post-install health verification timeout in seconds.
    /// </summary>
    public int HealthCheckTimeoutSeconds { get; set; } = 90;

    /// <summary>
    /// Maintenance window settings (local machine time).
    /// </summary>
    public MaintenanceWindowOptions MaintenanceWindow { get; set; } = new();

    /// <summary>
    /// Optional path to the pre-upgrade backup script shipped with QMS Universal (backup-before-upgrade.ps1).
    /// </summary>
    public string? BackupScriptPath { get; set; }

    /// <summary>
    /// Optional path to the local PostgreSQL bin directory (pg_dump.exe / psql.exe) used by backup-before-upgrade.ps1.
    /// </summary>
    public string? PostgreSqlBinDirectory { get; set; }

    /// <summary>
    /// When true, requires a verified COMPLETE PostgreSQL logical backup (pg_dump + manifest verification)
    /// before executing an application installer update.
    /// </summary>
    public bool RequireCompletePostgreSqlBackup { get; set; } = false;

    /// <summary>
    /// Timeout in seconds for executing backup-before-upgrade.ps1.
    /// </summary>
    public int BackupTimeoutSeconds { get; set; } = 300;

    /// <summary>
    /// Optional explicit override for current installed version in isolated tests only.
    /// </summary>
    [JsonIgnore]
    public string? InstalledVersionOverrideForTesting { get; set; }

    public string VaultDirectory => Path.Combine(UpdaterRootDirectory, "vault");
    public string CredentialVaultFilePath => Path.Combine(VaultDirectory, "updater_credential.dpapi");
    public string StagingDirectory => Path.Combine(UpdaterRootDirectory, "staging");
    public string RetainedInstallersDirectory => Path.Combine(UpdaterRootDirectory, "retained-installers");
    public string AuditLogFilePath => Path.Combine(UpdaterRootDirectory, "logs", "update-attempts.jsonl");
    public string StateFilePath => Path.Combine(UpdaterRootDirectory, "state", "updater-state.json");
    public string ConfigFilePath => Path.Combine(UpdaterRootDirectory, "updater-config.json");
    public string BackupsRootDirectory => Path.Combine(QmsProgramDataDirectory, "upgrade-backups");
    public string QmsBranchVaultFilePath => Path.Combine(QmsProgramDataDirectory, "vault", "branch_installation.dpapi");
    public string QmsRuntimeConfigPath => Path.Combine(QmsProgramDataDirectory, "qms-runtime.json");
    public string QmsEnvFilePath => Path.Combine(QmsProgramDataDirectory, ".env");
    public string QmsPgDataDirectory => Path.Combine(QmsProgramDataDirectory, "pgdata");
}

public sealed class MaintenanceWindowOptions
{
    /// <summary>
    /// Start hour in local 24-hour clock (inclusive). Default: 01:00.
    /// </summary>
    public int StartHourLocal { get; set; } = 1;

    /// <summary>
    /// End hour in local 24-hour clock (exclusive). Default: 05:00.
    /// Supports overnight wrap-around (e.g., 22 to 05).
    /// </summary>
    public int EndHourLocal { get; set; } = 5;

    /// <summary>
    /// Days of week allowed for automatic updates. Empty means every day within the hour window.
    /// </summary>
    public List<DayOfWeek> AllowedDays { get; set; } = [];

    /// <summary>
    /// If true, refuses installation when local backend status cannot be queried to confirm queue inactivity.
    /// </summary>
    public bool FailClosedWhenQueueStatusUnknown { get; set; } = true;
}

public static class UpdateSources
{
    public const string ControlPlane = "ControlPlane";
    public const string GitHubReleases = "GitHubReleases";
}
