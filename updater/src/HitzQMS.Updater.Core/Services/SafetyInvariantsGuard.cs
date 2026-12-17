using System.Security.Cryptography;
using System.ServiceProcess;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Captures and verifies critical QMS Universal preservation invariants before and after updates:
/// PostgreSQL remains running, local pgdata is untouched, and QMS DPAPI branch vault + credentials remain intact.
/// </summary>
public sealed class SafetyInvariantsGuard : ISafetyInvariantsGuard
{
    private readonly IOptions<UpdaterOptions> _options;
    private readonly IClock _clock;
    private readonly Func<string, bool>? _pgRunningProbeOverride;

    public SafetyInvariantsGuard(
        IOptions<UpdaterOptions> options,
        IClock clock,
        Func<string, bool>? pgRunningProbeOverride = null)
    {
        _options = options;
        _clock = clock;
        _pgRunningProbeOverride = pgRunningProbeOverride;
    }

    public SafetySnapshot CaptureSafetySnapshot()
    {
        var opts = _options.Value;
        var pgVersionPath = Path.Combine(opts.QmsPgDataDirectory, "PG_VERSION");
        var pgDataExisted = Directory.Exists(opts.QmsPgDataDirectory);
        var pgVersionMarker = File.Exists(pgVersionPath) ? File.ReadAllText(pgVersionPath).Trim() : null;

        var branchVaultExisted = File.Exists(opts.QmsBranchVaultFilePath);
        var branchVaultSha256 = branchVaultExisted ? ComputeFileSha256(opts.QmsBranchVaultFilePath) : null;

        var credsPath = Path.Combine(opts.QmsProgramDataDirectory, "credentials.json");
        var credsExisted = File.Exists(credsPath);
        var credsSha256 = credsExisted ? ComputeFileSha256(credsPath) : null;

        var envExisted = File.Exists(opts.QmsEnvFilePath);

        return new SafetySnapshot(
            pgDataExisted,
            pgVersionMarker,
            branchVaultExisted,
            branchVaultSha256,
            credsExisted,
            credsSha256,
            envExisted,
            _clock.UtcNow);
    }

    public SafetyCheckResult VerifyPreUpdateInvariants()
    {
        var opts = _options.Value;
        var pgRunning = IsPostgreSqlRunning(opts.PostgreSqlServiceName);
        if (!pgRunning)
        {
            return new SafetyCheckResult(
                Passed: false,
                PostgreSqlRunning: false,
                DatabasePreserved: Directory.Exists(opts.QmsPgDataDirectory),
                VaultPreserved: true,
                ViolationCode: "POSTGRESQL_NOT_RUNNING_PRE_UPDATE",
                ViolationDetail: $"PostgreSQL service '{opts.PostgreSqlServiceName}' is not running before update.");
        }

        return new SafetyCheckResult(
            Passed: true,
            PostgreSqlRunning: true,
            DatabasePreserved: true,
            VaultPreserved: true,
            ViolationCode: null,
            ViolationDetail: null);
    }

    public SafetyCheckResult VerifyPostUpdatePreservation(SafetySnapshot before)
    {
        var opts = _options.Value;
        var after = CaptureSafetySnapshot();
        var pgRunning = IsPostgreSqlRunning(opts.PostgreSqlServiceName);

        var dbPreserved = !before.PgDataExisted ||
                          (after.PgDataExisted && string.Equals(before.PgVersionMarker, after.PgVersionMarker, StringComparison.Ordinal));

        var vaultPreserved = !before.BranchVaultExisted ||
                             (after.BranchVaultExisted && string.Equals(before.BranchVaultSha256, after.BranchVaultSha256, StringComparison.OrdinalIgnoreCase));

        var credsPreserved = !before.CredentialsFileExisted ||
                             (after.CredentialsFileExisted && string.Equals(before.CredentialsFileSha256, after.CredentialsFileSha256, StringComparison.OrdinalIgnoreCase));

        if (!dbPreserved)
        {
            return new SafetyCheckResult(false, pgRunning, false, vaultPreserved, "SAFETY_PGDATA_ALTERED", "Local PostgreSQL data directory or PG_VERSION marker was altered or missing after update.");
        }

        if (!vaultPreserved)
        {
            return new SafetyCheckResult(false, pgRunning, dbPreserved, false, "SAFETY_BRANCH_VAULT_ALTERED", "Existing QMS DPAPI branch vault was modified or removed during update.");
        }

        if (!credsPreserved)
        {
            return new SafetyCheckResult(false, pgRunning, dbPreserved, vaultPreserved, "SAFETY_CREDENTIALS_ALTERED", "Existing QMS credentials.json was modified or removed during update.");
        }

        if (!pgRunning)
        {
            return new SafetyCheckResult(false, false, dbPreserved, vaultPreserved, "SAFETY_POSTGRESQL_STOPPED", "PostgreSQL service is no longer running after update.");
        }

        return new SafetyCheckResult(true, true, true, true, null, null);
    }

    private bool IsPostgreSqlRunning(string serviceName)
    {
        if (_pgRunningProbeOverride is not null)
        {
            return _pgRunningProbeOverride(serviceName);
        }

        try
        {
            using var sc = new ServiceController(serviceName);
            return sc.Status == ServiceControllerStatus.Running;
        }
        catch
        {
            return false;
        }
    }

    private static string ComputeFileSha256(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
    }
}
