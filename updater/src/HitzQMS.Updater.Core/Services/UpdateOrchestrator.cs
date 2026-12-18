using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Coordinates a complete, safety-enforced update cycle from manifest verification through
/// staging, package integrity checks, maintenance-window gating, backup, installation,
/// health verification, recovery state management, and local/remote audit reporting.
/// </summary>
public sealed class UpdateOrchestrator
{
    private readonly IOptions<UpdaterOptions> _options;
    private readonly IInstalledVersionProvider _versionProvider;
    private readonly IUpdateCredentialStore _credentialStore;
    private readonly IUpdateManifestClient _manifestClient;
    private readonly IManifestSignatureVerifier _manifestVerifier;
    private readonly IInstallationAuthorizationClient _authorizationClient;
    private readonly ISignedDownloadUrlClient _signedUrlClient;
    private readonly IStagingDirectoryManager _stagingManager;
    private readonly IPackageDownloader _packageDownloader;
    private readonly IPackageValidator _packageValidator;
    private readonly IMaintenanceWindowDetector _maintenanceWindowDetector;
    private readonly ISafetyInvariantsGuard _safetyGuard;
    private readonly IBackupOrchestrator _backupOrchestrator;
    private readonly IInstallerExecutor _installerExecutor;
    private readonly IHealthVerifier _healthVerifier;
    private readonly IUpdateStatusReporter _statusReporter;
    private readonly IUpdateAuditLog _auditLog;
    private readonly IClock _clock;
    private readonly ILogger<UpdateOrchestrator> _logger;

    public UpdateOrchestrator(
        IOptions<UpdaterOptions> options,
        IInstalledVersionProvider versionProvider,
        IUpdateCredentialStore credentialStore,
        IUpdateManifestClient manifestClient,
        IManifestSignatureVerifier manifestVerifier,
        IInstallationAuthorizationClient authorizationClient,
        ISignedDownloadUrlClient signedUrlClient,
        IStagingDirectoryManager stagingManager,
        IPackageDownloader packageDownloader,
        IPackageValidator packageValidator,
        IMaintenanceWindowDetector maintenanceWindowDetector,
        ISafetyInvariantsGuard safetyGuard,
        IBackupOrchestrator backupOrchestrator,
        IInstallerExecutor installerExecutor,
        IHealthVerifier healthVerifier,
        IUpdateStatusReporter statusReporter,
        IUpdateAuditLog auditLog,
        IClock clock,
        ILogger<UpdateOrchestrator> logger)
    {
        _options = options;
        _versionProvider = versionProvider;
        _credentialStore = credentialStore;
        _manifestClient = manifestClient;
        _manifestVerifier = manifestVerifier;
        _authorizationClient = authorizationClient;
        _signedUrlClient = signedUrlClient;
        _stagingManager = stagingManager;
        _packageDownloader = packageDownloader;
        _packageValidator = packageValidator;
        _maintenanceWindowDetector = maintenanceWindowDetector;
        _safetyGuard = safetyGuard;
        _backupOrchestrator = backupOrchestrator;
        _installerExecutor = installerExecutor;
        _healthVerifier = healthVerifier;
        _statusReporter = statusReporter;
        _auditLog = auditLog;
        _clock = clock;
        _logger = logger;
    }

    public async Task<UpdateCycleResult> RunUpdateCycleAsync(CancellationToken cancellationToken)
    {
        var attemptId = $"upd-{_clock.UtcNow:yyyyMMddHHmmss}-{Guid.NewGuid():N}"[..28];
        var startedAt = _clock.UtcNow;
        var opts = _options.Value;
        var stateStore = new UpdaterStateStore(opts.StateFilePath);
        var priorState = await stateStore.LoadAsync(cancellationToken).ConfigureAwait(false);

        var installed = await _versionProvider.GetInstalledInfoAsync(cancellationToken).ConfigureAwait(false);
        if (installed.OperationalCloudSyncDisabled)
        {
            _logger.LogInformation(
                "Operational QMS cloud synchronization is disabled (QMS_DISABLE_CLOUD_SYNC=1); HitzQMS-Updater continues operating independently.");
        }

        // 1. Load dedicated per-installation updater credential (DPAPI CurrentUser under SYSTEM).
        UpdaterCredential? credential;
        try
        {
            credential = await _credentialStore.LoadCredentialAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, "unconfigured", installed, null,
                UpdateOutcome.FailedConfigurationOrCredential, "CREDENTIAL_LOAD_FAILED", ex.Message,
                credential: null, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        if (credential is null)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, "unconfigured", installed, null,
                UpdateOutcome.FailedConfigurationOrCredential, "CREDENTIAL_MISSING",
                "Dedicated updater DPAPI credential is not provisioned under C:\\ProgramData\\HitzQMS\\updater\\vault.",
                credential: null, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // 2. Fetch signed manifest envelope.
        SignedManifestEnvelope envelope;
        try
        {
            envelope = await _manifestClient.FetchLatestManifestAsync(
                installed.ProductId,
                installed.UpdateChannel,
                credential,
                cancellationToken).ConfigureAwait(false);
        }
        catch (UpdaterControlPlaneException ex)
        {
            var outcome = OutcomeForControlPlaneError(ex.ErrorCode);

            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, null,
                outcome, ex.ErrorCode, ex.Message,
                credential: null, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (IsNetworkOrOfflineException(ex, cancellationToken))
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, null,
                UpdateOutcome.FailedOfflineOrNetwork, "OFFLINE_OR_NETWORK_UNAVAILABLE",
                $"Unable to reach update endpoint: {ex.Message}",
                credential: null, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // 3. Verify detached Ed25519 signature against pinned public key and parse manifest.
        var verification = _manifestVerifier.VerifyAndParse(
            envelope,
            installed.ProductId,
            installed.UpdateChannel,
            opts.MaxPackageSizeBytes);

        if (!verification.IsValid || verification.Manifest is null)
        {
            var outcome = verification.FailureCode is "MANIFEST_SIGNATURE_INVALID"
                or "MANIFEST_SIGNATURE_MALFORMED"
                or "MANIFEST_UNKNOWN_KEY_ID"
                or "MANIFEST_NO_PINNED_KEYS"
                or "MANIFEST_INVALID_PINNED_KEY"
                ? UpdateOutcome.RejectedInvalidManifestSignature
                : UpdateOutcome.RejectedManifestValidation;

            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, null,
                outcome, verification.FailureCode ?? "MANIFEST_INVALID",
                verification.FailureReason ?? "Manifest verification failed.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        var manifest = verification.Manifest;

        // 4. Version compatibility checks (minimum updater version & downgrade protection).
        if (!SemanticVersion.TryParse(installed.UpdaterVersion, out var currentUpdaterVer) || currentUpdaterVer is null ||
            !SemanticVersion.TryParse(manifest.MinimumUpdaterVersion, out var minUpdaterVer) || minUpdaterVer is null)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.RejectedUnsupportedVersion, "UPDATER_VERSION_PARSE_FAILED",
                "Unable to parse updater version compatibility bounds.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        if (currentUpdaterVer < minUpdaterVer)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.RejectedUnsupportedVersion, "UPDATER_VERSION_UNSUPPORTED",
                $"Installed updater version {currentUpdaterVer} is older than manifest minimumUpdaterVersion {minUpdaterVer}.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        if (!SemanticVersion.TryParse(installed.InstalledVersion, out var currentQmsVer) || currentQmsVer is null)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.RejectedUnsupportedVersion, "INSTALLED_VERSION_UNSUPPORTED",
                $"Installed QMS version '{installed.InstalledVersion}' is malformed or unsupported.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        var targetQmsVer = SemanticVersion.Parse(manifest.ReleaseVersion);
        if (targetQmsVer == currentQmsVer)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.UpToDate, null,
                $"Installation is already on version {currentQmsVer}.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        if (targetQmsVer < currentQmsVer)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.RejectedUnsupportedVersion, "DOWNGRADE_REJECTED",
                $"Refusing older release {targetQmsVer} when installed version is {currentQmsVer}.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // Schema-aware downgrade protection: refuse releases whose highest supported DB migration
        // is below the local PostgreSQL database's highest applied migration.
        if (manifest.MaxSupportedMigration.HasValue &&
            installed.HighestAppliedMigrationNumber.HasValue &&
            manifest.MaxSupportedMigration.Value < installed.HighestAppliedMigrationNumber.Value)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.RejectedUnsupportedVersion, "SCHEMA_DOWNGRADE_REJECTED",
                $"Refusing release {targetQmsVer} (maxSupportedMigration={manifest.MaxSupportedMigration.Value}) because local database already has migration #{installed.HighestAppliedMigrationNumber.Value} ({installed.HighestAppliedMigration ?? "unknown"}) applied.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // 5. Request installation authorization.
        InstallationAuthorizationResult authResult;
        try
        {
            authResult = await _authorizationClient.AuthorizeInstallationAsync(
                new InstallationAuthorizationRequest(
                    credential.InstallationId,
                    installed.ProductId,
                    installed.InstalledVersion,
                    manifest.ReleaseVersion,
                    installed.UpdateChannel,
                    installed.UpdaterVersion),
                credential,
                cancellationToken).ConfigureAwait(false);
        }
        catch (UpdaterControlPlaneException ex)
        {
            var outcome = OutcomeForControlPlaneError(ex.ErrorCode);

            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                outcome, ex.ErrorCode, ex.Message,
                credential: null, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (IsNetworkOrOfflineException(ex, cancellationToken))
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedOfflineOrNetwork, "AUTHORIZATION_OFFLINE",
                $"Unable to authorize update due to network error: {ex.Message}",
                credential: null, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        if (!authResult.IsAuthorized || string.IsNullOrWhiteSpace(authResult.AuthorizationGrantId))
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.RejectedUnauthorized, authResult.DenialCode ?? "INSTALLATION_UNAUTHORIZED",
                authResult.DenialReason ?? "Update installation was not authorized by control plane.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // 6. Request short-lived signed download URL.
        SignedDownloadUrlResult signedUrlResult;
        try
        {
            signedUrlResult = await _signedUrlClient.RequestSignedDownloadUrlAsync(
                new SignedDownloadUrlRequest(
                    credential.InstallationId,
                    authResult.AuthorizationGrantId,
                    manifest.PackagePath,
                    manifest.ReleaseVersion,
                    manifest.Sha512),
                credential,
                cancellationToken).ConfigureAwait(false);
        }
        catch (UpdaterControlPlaneException ex)
        {
            var outcome = OutcomeForControlPlaneError(ex.ErrorCode);

            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                outcome, ex.ErrorCode, ex.Message,
                credential: null, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (IsNetworkOrOfflineException(ex, cancellationToken))
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedOfflineOrNetwork, "SIGNED_URL_OFFLINE",
                $"Unable to request signed download URL due to network error: {ex.Message}",
                credential: null, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        if (!signedUrlResult.Success || signedUrlResult.DownloadUri is null)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedOfflineOrNetwork, signedUrlResult.ErrorCode ?? "SIGNED_URL_FAILED",
                signedUrlResult.ErrorMessage ?? "Failed to obtain signed download URL.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // Enforce signed download URL expiration before initiating download.
        if (signedUrlResult.ExpiresAtUtc.HasValue && signedUrlResult.ExpiresAtUtc.Value <= _clock.UtcNow)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedDownloadUrlExpired, "DOWNLOAD_URL_EXPIRED",
                $"Signed download URL already expired at {signedUrlResult.ExpiresAtUtc.Value:O}.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // 7. Download artifact to protected staging directory.
        var stagingDir = _stagingManager.EnsureProtectedStagingDirectory();
        var downloadResult = await _packageDownloader.DownloadToStagingAsync(
            signedUrlResult.DownloadUri,
            manifest,
            stagingDir,
            cancellationToken).ConfigureAwait(false);

        if (!downloadResult.Success || string.IsNullOrWhiteSpace(downloadResult.StagedFilePath))
        {
            _stagingManager.CleanupFailedStagingArtifact(downloadResult.StagedFilePath);
            var outcome = downloadResult.WasUrlExpired
                ? UpdateOutcome.FailedDownloadUrlExpired
                : downloadResult.WasInterrupted
                    ? UpdateOutcome.FailedDownloadInterrupted
                    : UpdateOutcome.FailedOfflineOrNetwork;

            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                outcome, downloadResult.ErrorCode ?? "DOWNLOAD_FAILED",
                downloadResult.ErrorMessage ?? "Package download failed.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        var stagedPath = downloadResult.StagedFilePath;

        // 8. Validate package size, SHA-512 hash, and Authenticode signature/publisher.
        var validation = await _packageValidator.ValidateAsync(stagedPath, manifest, cancellationToken).ConfigureAwait(false);
        if (!validation.IsValid)
        {
            _stagingManager.CleanupFailedStagingArtifact(stagedPath);
            var outcome = validation.FailureCode?.StartsWith("AUTHENTICODE_", StringComparison.OrdinalIgnoreCase) == true
                ? UpdateOutcome.FailedAuthenticode
                : UpdateOutcome.FailedPackageIntegrity;

            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                outcome, validation.FailureCode ?? "PACKAGE_VALIDATION_FAILED",
                validation.FailureReason ?? "Staged package validation failed.",
                credential, stagedPath: null, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // 9. Maintenance-window and active queue operations gate (NEVER install during active queue operations).
        var maintenance = await _maintenanceWindowDetector.EvaluateAsync(manifest, cancellationToken).ConfigureAwait(false);
        if (!maintenance.IsSafeToInstall)
        {
            var outcome = maintenance.ActiveQueueDetected
                ? UpdateOutcome.DeferredActiveQueue
                : UpdateOutcome.DeferredMaintenanceWindow;

            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                outcome, maintenance.ReasonCode, maintenance.ReasonDetail,
                credential, stagedPath, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // 10. Pre-update safety invariants & non-destructive backup.
        var beforeSnapshot = _safetyGuard.CaptureSafetySnapshot();
        var preCheck = _safetyGuard.VerifyPreUpdateInvariants();
        if (!preCheck.Passed)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedSafetyGuard, preCheck.ViolationCode ?? "PRE_UPDATE_SAFETY_FAILED",
                preCheck.ViolationDetail ?? "Pre-update safety check failed.",
                credential, stagedPath, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        var backup = await _backupOrchestrator.CreateVerifiedBackupAsync(
            installed.InstalledVersion,
            manifest.ReleaseVersion,
            cancellationToken).ConfigureAwait(false);

        if (!backup.Success || string.IsNullOrWhiteSpace(backup.BackupDirectory))
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedBackup, backup.ErrorCode ?? "BACKUP_FAILED",
                backup.ErrorMessage ?? "Verified pre-upgrade backup could not be created.",
                credential, stagedPath, retainedInstaller: priorState.LastRetainedPreviousInstallerPath,
                backupDir: priorState.LastVerifiedBackupDirectory, requiresRecovery: priorState.RecoveryPending,
                priorState, stateStore, cancellationToken).ConfigureAwait(false);
        }

        // Retain verified installer (while keeping previous retained installer intact).
        var previousRetainedInstaller = _stagingManager.GetLatestRetainedInstallerPath()
            ?? priorState.LastRetainedPreviousInstallerPath;
        var retainedCurrentInstaller = await _stagingManager.RetainVerifiedInstallerAsync(
            stagedPath,
            manifest.ReleaseVersion,
            cancellationToken).ConfigureAwait(false);

        // 11. Execute verified signed installer (no remote PowerShell, no stopping PostgreSQL, no destructive DB rollback).
        var execResult = await _installerExecutor.ExecuteVerifiedInstallerAsync(
            new InstallerExecutionRequest(
                stagedPath,
                manifest.ReleaseVersion,
                installed.InstalledVersion,
                previousRetainedInstaller,
                backup.BackupDirectory,
                TimeSpan.FromSeconds(Math.Max(10, opts.InstallerTimeoutSeconds))),
            cancellationToken).ConfigureAwait(false);

        var postSafety = _safetyGuard.VerifyPostUpdatePreservation(beforeSnapshot);
        if (!execResult.Success)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedInstallerExecution, execResult.ErrorCode ?? "INSTALLER_FAILED",
                $"{execResult.ErrorMessage} Verified backup retained at '{backup.BackupDirectory}'.",
                credential, stagedPath, retainedInstaller: previousRetainedInstaller ?? retainedCurrentInstaller,
                backupDir: backup.BackupDirectory, requiresRecovery: true,
                priorState, stateStore, cancellationToken,
                pgPreserved: postSafety.PostgreSqlRunning && !execResult.PostgreSqlStoppedByUpdater,
                dbPreserved: postSafety.DatabasePreserved && !execResult.DestructiveDbRollbackPerformed,
                vaultPreserved: postSafety.VaultPreserved).ConfigureAwait(false);
        }

        if (!postSafety.Passed)
        {
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedSafetyGuard, postSafety.ViolationCode ?? "POST_UPDATE_SAFETY_VIOLATION",
                postSafety.ViolationDetail ?? "Post-update preservation invariant failed.",
                credential, stagedPath, retainedInstaller: previousRetainedInstaller ?? retainedCurrentInstaller,
                backupDir: backup.BackupDirectory, requiresRecovery: true,
                priorState, stateStore, cancellationToken,
                pgPreserved: postSafety.PostgreSqlRunning,
                dbPreserved: postSafety.DatabasePreserved,
                vaultPreserved: postSafety.VaultPreserved).ConfigureAwait(false);
        }

        // 12. Verify QMS backend and PostgreSQL health after installation.
        var health = await _healthVerifier.VerifyPostInstallHealthAsync(
            manifest.ReleaseVersion,
            TimeSpan.FromSeconds(Math.Max(5, opts.HealthCheckTimeoutSeconds)),
            cancellationToken).ConfigureAwait(false);

        if (!health.IsHealthy)
        {
            // Never perform automatic destructive database rollback; record recovery state and retain backups/installers.
            return await FinalizeAttemptAsync(
                attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
                UpdateOutcome.FailedPostInstallHealthCheck, health.FailureCode ?? "POST_INSTALL_HEALTH_FAILED",
                $"{health.FailureReason} Automatic destructive DB rollback intentionally disabled. Verified backup retained at '{backup.BackupDirectory}'.",
                credential, stagedPath, retainedInstaller: previousRetainedInstaller ?? retainedCurrentInstaller,
                backupDir: backup.BackupDirectory, requiresRecovery: true,
                priorState, stateStore, cancellationToken,
                pgPreserved: health.PostgreSqlServiceRunning,
                dbPreserved: postSafety.DatabasePreserved,
                vaultPreserved: postSafety.VaultPreserved).ConfigureAwait(false);
        }

        // Success (also clears prior recovery-pending flag if recovering from an earlier failed update).
        return await FinalizeAttemptAsync(
            attemptId, startedAt, credential.InstallationId, installed, manifest.ReleaseVersion,
            UpdateOutcome.InstalledAndVerified, null,
            $"Successfully updated QMS Universal from {installed.InstalledVersion} to {manifest.ReleaseVersion} and verified backend + PostgreSQL health.",
            credential, stagedPath, retainedInstaller: retainedCurrentInstaller,
            backupDir: backup.BackupDirectory, requiresRecovery: false,
            priorState, stateStore, cancellationToken,
            pgPreserved: true,
            dbPreserved: true,
            vaultPreserved: true).ConfigureAwait(false);
    }

    private async Task<UpdateCycleResult> FinalizeAttemptAsync(
        string attemptId,
        DateTimeOffset startedAt,
        string installationId,
        InstalledInstallationInfo installed,
        string? targetVersion,
        UpdateOutcome outcome,
        string? errorCode,
        string message,
        UpdaterCredential? credential,
        string? stagedPath,
        string? retainedInstaller,
        string? backupDir,
        bool requiresRecovery,
        PersistedUpdaterState priorState,
        UpdaterStateStore stateStore,
        CancellationToken cancellationToken,
        bool pgPreserved = true,
        bool dbPreserved = true,
        bool vaultPreserved = true)
    {
        var completedAt = _clock.UtcNow;

        var record = new UpdateAttemptRecord(
            AttemptId: attemptId,
            StartedAtUtc: startedAt,
            CompletedAtUtc: completedAt,
            InstallationId: installationId,
            ProductId: installed.ProductId,
            Channel: installed.UpdateChannel,
            CurrentVersion: installed.InstalledVersion,
            TargetVersion: targetVersion,
            OperationalCloudSyncDisabled: installed.OperationalCloudSyncDisabled,
            Outcome: outcome,
            ErrorCode: errorCode,
            Message: message,
            StagedPackagePath: stagedPath,
            RetainedPreviousInstallerPath: retainedInstaller,
            VerifiedBackupDirectory: backupDir,
            PostgreSqlPreserved: pgPreserved,
            DatabasePreserved: dbPreserved,
            VaultPreserved: vaultPreserved,
            RecoveryStateRecorded: requiresRecovery);

        await _auditLog.AppendAsync(record, cancellationToken).ConfigureAwait(false);

        var isFailure = outcome is not UpdateOutcome.UpToDate
            and not UpdateOutcome.InstalledAndVerified
            and not UpdateOutcome.DeferredMaintenanceWindow
            and not UpdateOutcome.DeferredActiveQueue;

        var updatedState = new PersistedUpdaterState
        {
            LastCheckUtc = completedAt,
            LastInstalledVersion = outcome == UpdateOutcome.InstalledAndVerified
                ? targetVersion
                : (priorState.LastInstalledVersion ?? installed.InstalledVersion),
            LastAttemptedVersion = targetVersion ?? priorState.LastAttemptedVersion,
            LastOutcome = outcome,
            LastErrorCode = errorCode,
            LastVerifiedBackupDirectory = backupDir ?? priorState.LastVerifiedBackupDirectory,
            LastRetainedPreviousInstallerPath = retainedInstaller ?? priorState.LastRetainedPreviousInstallerPath,
            RecoveryPending = requiresRecovery,
            RecoveryGuidance = requiresRecovery
                ? $"Non-destructive recovery available. Verified backup: '{backupDir}'. Retained installer: '{retainedInstaller}'."
                : null,
            ConsecutiveFailures = isFailure ? priorState.ConsecutiveFailures + 1 : 0
        };

        await stateStore.SaveAsync(updatedState, cancellationToken).ConfigureAwait(false);

        if (credential is not null && outcome != UpdateOutcome.FailedOfflineOrNetwork)
        {
            try
            {
                await _statusReporter.ReportStatusAsync(
                    new UpdateStatusReport(
                        attemptId,
                        credential.InstallationId,
                        installed.ProductId,
                        installed.UpdateChannel,
                        installed.InstalledVersion,
                        targetVersion,
                        outcome,
                        errorCode,
                        message,
                        requiresRecovery,
                        retainedInstaller,
                        backupDir,
                        completedAt),
                    credential,
                    cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Update status reporting failed (non-fatal; attempt recorded locally).");
            }
        }

        return new UpdateCycleResult(
            attemptId,
            outcome,
            installed.InstalledVersion,
            targetVersion,
            errorCode,
            message,
            requiresRecovery,
            backupDir,
            retainedInstaller);
    }

    /// <summary>Maps an update-source error code to the attempt outcome.</summary>
    internal static UpdateOutcome OutcomeForControlPlaneError(string errorCode) => errorCode switch
    {
        "SUPABASE_UNAVAILABLE" or "UPDATE_SOURCE_UNAVAILABLE" => UpdateOutcome.FailedServiceUnavailable,
        "NO_RELEASE_PUBLISHED" => UpdateOutcome.UpToDate,
        "RELEASE_ASSET_MISSING" => UpdateOutcome.RejectedManifestValidation,
        _ => UpdateOutcome.RejectedInvalidCredentials
    };

    private static bool IsNetworkOrOfflineException(Exception ex, CancellationToken callerToken)
    {
        return ex is HttpRequestException ||
               (ex is TaskCanceledException && !callerToken.IsCancellationRequested) ||
               ex is IOException;
    }
}
