using System.Text.Json.Serialization;

namespace HitzQMS.Updater.Core.Models;

public sealed record UpdaterCredential
{
    public const string RequiredScope = "hitzqms_updater_installation_v1";

    [JsonPropertyName("installationId")]
    public required string InstallationId { get; init; }

    [JsonPropertyName("updateToken")]
    public required string UpdateToken { get; init; }

    [JsonPropertyName("keyScope")]
    public string KeyScope { get; init; } = RequiredScope;

    [JsonPropertyName("createdAtUtc")]
    public DateTimeOffset CreatedAtUtc { get; init; } = DateTimeOffset.UtcNow;

    [JsonPropertyName("rotatedAtUtc")]
    public DateTimeOffset? RotatedAtUtc { get; init; }
}

public sealed record InstalledInstallationInfo(
    string ProductId,
    string InstalledVersion,
    string UpdateChannel,
    string UpdaterVersion,
    string? InstallPath,
    string VersionSource,
    bool OperationalCloudSyncDisabled,
    int? HighestAppliedMigrationNumber = null,
    string? HighestAppliedMigration = null);

public sealed record InstallationAuthorizationRequest(
    string InstallationId,
    string ProductId,
    string CurrentVersion,
    string TargetVersion,
    string Channel,
    string UpdaterVersion);

public sealed record InstallationAuthorizationResult(
    bool IsAuthorized,
    string? AuthorizationGrantId,
    DateTimeOffset? ExpiresAtUtc,
    string? DenialCode,
    string? DenialReason);

public sealed record SignedDownloadUrlRequest(
    string InstallationId,
    string AuthorizationGrantId,
    string PackagePath,
    string TargetVersion,
    string ExpectedSha512);

public sealed record SignedDownloadUrlResult(
    bool Success,
    Uri? DownloadUri,
    DateTimeOffset? ExpiresAtUtc,
    string? ErrorCode,
    string? ErrorMessage);

public sealed record PackageDownloadResult(
    bool Success,
    string? StagedFilePath,
    long BytesDownloaded,
    bool WasInterrupted,
    string? ErrorCode,
    string? ErrorMessage,
    bool WasUrlExpired = false);

public sealed record AuthenticodeVerificationResult(
    bool IsValid,
    string? SignerSubject,
    string? SignerThumbprintSha256,
    string? FailureCode,
    string? FailureReason);

public sealed record PackageValidationResult(
    bool IsValid,
    long ActualSizeBytes,
    string? ActualSha512,
    AuthenticodeVerificationResult? AuthenticodeResult,
    string? FailureCode,
    string? FailureReason);

public sealed record BackupResult(
    bool Success,
    string? BackupDirectory,
    string? ManifestPath,
    string Completeness,
    bool DatabasePreserved,
    bool OutboxAndDeliveryPreserved,
    bool VaultPreserved,
    string? ErrorCode,
    string? ErrorMessage);

public sealed record QueueActivitySnapshot(
    bool BackendReachable,
    int WaitingTickets,
    int ActiveCounters,
    bool HasActiveQueueOperations,
    string? DiagnosticNote);

public sealed record MaintenanceWindowEvaluation(
    bool IsSafeToInstall,
    bool WithinConfiguredWindow,
    bool ActiveQueueDetected,
    string ReasonCode,
    string ReasonDetail,
    DateTimeOffset EvaluatedAtUtc);

public sealed record InstallerExecutionRequest(
    string VerifiedInstallerPath,
    string TargetVersion,
    string CurrentVersion,
    string? PreviousInstallerRetainedPath,
    string BackupDirectory,
    TimeSpan Timeout);

public sealed record InstallerExecutionResult(
    bool Success,
    int ExitCode,
    bool TimedOut,
    bool PostgreSqlStoppedByUpdater,
    bool DestructiveDbRollbackPerformed,
    string? ErrorCode,
    string? ErrorMessage);

public sealed record HealthVerificationResult(
    bool IsHealthy,
    bool BackendHealthy,
    bool PostgreSqlHealthy,
    bool PostgreSqlServiceRunning,
    string? ReportedBackendVersion,
    string? FailureCode,
    string? FailureReason);

[JsonConverter(typeof(JsonStringEnumConverter))]
public enum UpdateOutcome
{
    UpToDate,
    InstalledAndVerified,
    DeferredMaintenanceWindow,
    DeferredActiveQueue,
    RejectedInvalidManifestSignature,
    RejectedManifestValidation,
    RejectedUnsupportedVersion,
    RejectedUnauthorized,
    RejectedInvalidCredentials,
    FailedOfflineOrNetwork,
    FailedServiceUnavailable,
    FailedDownloadUrlExpired,
    FailedDownloadInterrupted,
    FailedPackageIntegrity,
    FailedAuthenticode,
    FailedBackup,
    FailedInstallerExecution,
    FailedPostInstallHealthCheck,
    FailedConfigurationOrCredential,
    FailedSafetyGuard
}

public sealed record UpdateStatusReport(
    string AttemptId,
    string InstallationId,
    string ProductId,
    string Channel,
    string FromVersion,
    string? TargetVersion,
    UpdateOutcome Outcome,
    string? ErrorCode,
    string? Summary,
    bool RequiresManualRecovery,
    string? RetainedPreviousInstallerPath,
    string? VerifiedBackupDirectory,
    DateTimeOffset ReportedAtUtc);

public sealed record UpdateAttemptRecord(
    string AttemptId,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset CompletedAtUtc,
    string InstallationId,
    string ProductId,
    string Channel,
    string CurrentVersion,
    string? TargetVersion,
    bool OperationalCloudSyncDisabled,
    UpdateOutcome Outcome,
    string? ErrorCode,
    string? Message,
    string? StagedPackagePath,
    string? RetainedPreviousInstallerPath,
    string? VerifiedBackupDirectory,
    bool PostgreSqlPreserved,
    bool DatabasePreserved,
    bool VaultPreserved,
    bool RecoveryStateRecorded);

public sealed record UpdateCycleResult(
    string AttemptId,
    UpdateOutcome Outcome,
    string? CurrentVersion,
    string? TargetVersion,
    string? ErrorCode,
    string Message,
    bool RequiresRecovery = false,
    string? VerifiedBackupDirectory = null,
    string? RetainedPreviousInstallerPath = null);
