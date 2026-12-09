using HitzQMS.Updater.Core.Models;

namespace HitzQMS.Updater.Core.Contracts;

/// <summary>
/// Retrieves the latest release manifest raw bytes and detached Ed25519 signature for a channel.
/// </summary>
public interface IUpdateManifestClient
{
    Task<SignedManifestEnvelope> FetchLatestManifestAsync(
        string productId,
        string channel,
        UpdaterCredential credential,
        CancellationToken cancellationToken);
}

/// <summary>
/// Requests installation authorization from the update control plane (mocked in M1; Supabase Edge Function in later milestones).
/// </summary>
public interface IInstallationAuthorizationClient
{
    Task<InstallationAuthorizationResult> AuthorizeInstallationAsync(
        InstallationAuthorizationRequest request,
        UpdaterCredential credential,
        CancellationToken cancellationToken);
}

/// <summary>
/// Requests a short-lived signed download URL for an authorized release artifact.
/// </summary>
public interface ISignedDownloadUrlClient
{
    Task<SignedDownloadUrlResult> RequestSignedDownloadUrlAsync(
        SignedDownloadUrlRequest request,
        UpdaterCredential credential,
        CancellationToken cancellationToken);
}

/// <summary>
/// Downloads an installer package safely into the protected staging directory.
/// </summary>
public interface IPackageDownloader
{
    Task<PackageDownloadResult> DownloadToStagingAsync(
        Uri signedDownloadUri,
        ReleaseManifest manifest,
        string stagingDirectory,
        CancellationToken cancellationToken);
}

/// <summary>
/// Verifies detached Ed25519 signatures over exact manifest bytes against pinned public keys
/// and validates the deserialized manifest structure.
/// </summary>
public interface IManifestSignatureVerifier
{
    ManifestVerificationResult VerifyAndParse(
        SignedManifestEnvelope envelope,
        string expectedProductId,
        string expectedChannel,
        long maxPackageSizeBytes);
}

/// <summary>
/// Validates downloaded installer package size, SHA-512 hash, and Windows Authenticode signature/publisher.
/// </summary>
public interface IPackageValidator
{
    Task<PackageValidationResult> ValidateAsync(
        string stagedPackagePath,
        ReleaseManifest manifest,
        CancellationToken cancellationToken);
}

/// <summary>
/// Verifies Windows Authenticode digital signature trust chain and publisher identity.
/// </summary>
public interface IAuthenticodeVerifier
{
    AuthenticodeVerificationResult VerifyFile(
        string filePath,
        AuthenticodePublisherIdentity expectedPublisher);
}

/// <summary>
/// Orchestrates non-destructive pre-upgrade backup preserving database, outbox, delivery records, and DPAPI vault.
/// </summary>
public interface IBackupOrchestrator
{
    Task<BackupResult> CreateVerifiedBackupAsync(
        string currentVersion,
        string targetVersion,
        CancellationToken cancellationToken);
}

/// <summary>
/// Evaluates maintenance-window eligibility and checks for active queue operations.
/// </summary>
public interface IMaintenanceWindowDetector
{
    Task<MaintenanceWindowEvaluation> EvaluateAsync(
        ReleaseManifest manifest,
        CancellationToken cancellationToken);
}

/// <summary>
/// Executes a verified, signed installer package safely without arbitrary remote PowerShell or shell access.
/// </summary>
public interface IInstallerExecutor
{
    Task<InstallerExecutionResult> ExecuteVerifiedInstallerAsync(
        InstallerExecutionRequest request,
        CancellationToken cancellationToken);
}

/// <summary>
/// Verifies QMS backend HTTP health and local PostgreSQL service/connectivity health after installation.
/// </summary>
public interface IHealthVerifier
{
    Task<HealthVerificationResult> VerifyPostInstallHealthAsync(
        string expectedVersion,
        TimeSpan timeout,
        CancellationToken cancellationToken);
}

/// <summary>
/// Reports update attempt outcomes to the control plane (mocked in M1).
/// </summary>
public interface IUpdateStatusReporter
{
    Task<bool> ReportStatusAsync(
        UpdateStatusReport report,
        UpdaterCredential credential,
        CancellationToken cancellationToken);
}

/// <summary>
/// Persists every update attempt and outcome locally in append-only JSON Lines format.
/// </summary>
public interface IUpdateAuditLog
{
    Task AppendAsync(UpdateAttemptRecord record, CancellationToken cancellationToken);
    Task<IReadOnlyList<UpdateAttemptRecord>> ReadAllAsync(CancellationToken cancellationToken);
}

/// <summary>
/// Resolves installed QMS Universal version, configured channel, updater version, and cloud sync flag.
/// </summary>
public interface IInstalledVersionProvider
{
    Task<InstalledInstallationInfo> GetInstalledInfoAsync(CancellationToken cancellationToken);
}

/// <summary>
/// Manages the dedicated per-installation updater credential encrypted via Windows DPAPI CurrentUser under SYSTEM.
/// </summary>
public interface IUpdateCredentialStore
{
    Task<UpdaterCredential?> LoadCredentialAsync(CancellationToken cancellationToken);
    Task SaveCredentialAsync(UpdaterCredential credential, CancellationToken cancellationToken);
}

/// <summary>
/// Verifies that the process is operating under NT AUTHORITY\SYSTEM (S-1-5-18) when required.
/// </summary>
public interface ISystemIdentityGuard
{
    string GetCurrentSecurityIdentifier();
    bool IsRunningAsSystem();
    void EnsureSystemIdentityIfRequired(bool enforceSystemIdentity, string operationName);
}

/// <summary>
/// Manages the protected staging directory, ACL hardening, and retention of verified previous installers.
/// </summary>
public interface IStagingDirectoryManager
{
    string EnsureProtectedStagingDirectory();
    Task<string> RetainVerifiedInstallerAsync(string verifiedInstallerPath, string version, CancellationToken cancellationToken);
    string? GetLatestRetainedInstallerPath();
    void CleanupFailedStagingArtifact(string? stagedFilePath);
}

/// <summary>
/// Enforces safety invariants: never stopping PostgreSQL, preserving pgdata/outbox/vault, and validating critical state.
/// </summary>
public interface ISafetyInvariantsGuard
{
    SafetyCheckResult VerifyPreUpdateInvariants();
    SafetyCheckResult VerifyPostUpdatePreservation(SafetySnapshot beforeSnapshot);
    SafetySnapshot CaptureSafetySnapshot();
}

public sealed record SafetySnapshot(
    bool PgDataExisted,
    string? PgVersionMarker,
    bool BranchVaultExisted,
    string? BranchVaultSha256,
    bool CredentialsFileExisted,
    string? CredentialsFileSha256,
    bool EnvFileExisted,
    DateTimeOffset CapturedAtUtc);

public sealed record SafetyCheckResult(
    bool Passed,
    bool PostgreSqlRunning,
    bool DatabasePreserved,
    bool VaultPreserved,
    string? ViolationCode,
    string? ViolationDetail);

/// <summary>
/// Safe process invocation abstraction (UseShellExecute=false, explicit file path, no shell interpolation).
/// </summary>
public interface IProcessRunner
{
    Task<ProcessExecutionResult> RunAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        string workingDirectory,
        TimeSpan timeout,
        CancellationToken cancellationToken);
}

public sealed record ProcessExecutionResult(int ExitCode, bool TimedOut, string StandardOutput, string StandardError);

/// <summary>
/// Clock and delay abstraction for deterministic scheduling, maintenance-window checks, and tests.
/// </summary>
public interface IClock
{
    DateTimeOffset UtcNow { get; }
    DateTimeOffset LocalNow { get; }
    Task DelayAsync(TimeSpan delay, CancellationToken cancellationToken);
}
