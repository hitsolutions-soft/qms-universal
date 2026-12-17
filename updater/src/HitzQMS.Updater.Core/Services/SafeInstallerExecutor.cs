using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Executes ONLY a verified, Authenticode-signed installer package located inside the protected staging directory.
/// Explicitly forbids PowerShell, cmd.exe, script interpreters, remote shell execution, stopping PostgreSQL,
/// and destructive database rollbacks.
/// </summary>
public sealed class SafeInstallerExecutor : IInstallerExecutor
{
    private static readonly HashSet<string> ForbiddenExecutableNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "powershell.exe",
        "pwsh.exe",
        "cmd.exe",
        "wscript.exe",
        "cscript.exe",
        "mshta.exe",
        "rundll32.exe",
        "regsvr32.exe",
        "certutil.exe",
        "bitsadmin.exe",
        "bash.exe",
        "wsl.exe",
        "sh.exe"
    };

    private static readonly HashSet<string> AllowedExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".exe",
        ".msi"
    };

    private readonly IProcessRunner _processRunner;
    private readonly IOptions<UpdaterOptions> _options;

    public SafeInstallerExecutor(IProcessRunner processRunner, IOptions<UpdaterOptions> options)
    {
        _processRunner = processRunner;
        _options = options;
    }

    public async Task<InstallerExecutionResult> ExecuteVerifiedInstallerAsync(
        InstallerExecutionRequest request,
        CancellationToken cancellationToken)
    {
        if (request is null || string.IsNullOrWhiteSpace(request.VerifiedInstallerPath))
        {
            return Failure(-1, false, "INSTALLER_PATH_MISSING", "Verified installer path is required.");
        }

        var fullInstallerPath = Path.GetFullPath(request.VerifiedInstallerPath);
        var fullStagingDir = Path.GetFullPath(_options.Value.StagingDirectory)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;

        if (!fullInstallerPath.StartsWith(fullStagingDir, StringComparison.OrdinalIgnoreCase))
        {
            return Failure(-1, false, "INSTALLER_OUTSIDE_STAGING", "Refusing to execute installer outside the protected staging directory.");
        }

        if (!File.Exists(fullInstallerPath))
        {
            return Failure(-1, false, "INSTALLER_FILE_MISSING", "Verified installer file was not found in staging.");
        }

        var fileName = Path.GetFileName(fullInstallerPath);
        var extension = Path.GetExtension(fullInstallerPath);

        if (ForbiddenExecutableNames.Contains(fileName) || !AllowedExtensions.Contains(extension))
        {
            return Failure(
                -1,
                false,
                "INSTALLER_FORBIDDEN_BINARY",
                $"Refusing to execute disallowed binary or script '{fileName}'. Remote shell and PowerShell execution are strictly forbidden.");
        }

        // Fixed static silent installer arguments only — never accepts command-line arguments from remote manifests.
        string executableToRun;
        IReadOnlyList<string> args;
        if (string.Equals(extension, ".msi", StringComparison.OrdinalIgnoreCase))
        {
            var systemDir = Environment.GetFolderPath(Environment.SpecialFolder.System);
            executableToRun = Path.Combine(systemDir, "msiexec.exe");
            args = ["/i", fullInstallerPath, "/qn", "/norestart"];
        }
        else
        {
            executableToRun = fullInstallerPath;
            args = ["/S"];
        }

        // Never stops PostgreSQL; never performs destructive DB rollback.
        var execResult = await _processRunner.RunAsync(
            executableToRun,
            args,
            _options.Value.StagingDirectory,
            request.Timeout,
            cancellationToken).ConfigureAwait(false);

        if (execResult.TimedOut)
        {
            return Failure(
                execResult.ExitCode,
                timedOut: true,
                "INSTALLER_TIMEOUT",
                $"Installer execution timed out after {request.Timeout.TotalSeconds:F0} seconds. Existing database and backups preserved.");
        }

        if (execResult.ExitCode != 0)
        {
            return Failure(
                execResult.ExitCode,
                timedOut: false,
                "INSTALLER_NONZERO_EXIT",
                $"Installer exited with non-zero code {execResult.ExitCode}. Existing database preserved; no destructive rollback performed.");
        }

        return new InstallerExecutionResult(
            Success: true,
            ExitCode: 0,
            TimedOut: false,
            PostgreSqlStoppedByUpdater: false,
            DestructiveDbRollbackPerformed: false,
            ErrorCode: null,
            ErrorMessage: null);
    }

    private static InstallerExecutionResult Failure(int exitCode, bool timedOut, string code, string message) =>
        new(
            Success: false,
            ExitCode: exitCode,
            TimedOut: timedOut,
            PostgreSqlStoppedByUpdater: false,
            DestructiveDbRollbackPerformed: false,
            ErrorCode: code,
            ErrorMessage: message);
}
