using System.Diagnostics;
using System.Text;
using HitzQMS.Updater.Core.Contracts;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Launches explicitly specified binaries with UseShellExecute=false, structured ArgumentList,
/// scrubbed environment variables, and bounded execution timeouts.
/// </summary>
public sealed class SafeProcessRunner : IProcessRunner
{
    private static readonly string[] ScrubbedEnvVars =
    [
        "JWT_SECRET",
        "JWT_REFRESH_SECRET",
        "DB_PASSWORD",
        "PGPASSWORD",
        "LOCAL_PG_PASSWORD",
        "SUPABASE_SERVICE_ROLE_KEY",
        "CREDENTIAL_VAULT_KEY",
        "MASTER_ENCRYPTION_KEY"
    ];

    public async Task<ProcessExecutionResult> RunAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        string workingDirectory,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        var psi = new ProcessStartInfo
        {
            FileName = fileName,
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };

        foreach (var envKey in ScrubbedEnvVars)
        {
            psi.Environment.Remove(envKey);
        }

        foreach (var arg in arguments)
        {
            psi.ArgumentList.Add(arg);
        }

        using var process = new Process { StartInfo = psi };
        var stdout = new StringBuilder();
        var stderr = new StringBuilder();

        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data is not null) stdout.AppendLine(e.Data);
        };
        process.ErrorDataReceived += (_, e) =>
        {
            if (e.Data is not null) stderr.AppendLine(e.Data);
        };

        if (!process.Start())
        {
            return new ProcessExecutionResult(-1, false, string.Empty, "Failed to start process.");
        }

        process.BeginOutputReadLine();
        process.BeginErrorReadLine();

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCts.CancelAfter(timeout);

        try
        {
            await process.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
            return new ProcessExecutionResult(process.ExitCode, false, stdout.ToString(), stderr.ToString());
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                process.Kill(entireProcessTree: true);
            }
            catch
            {
                // Best-effort process cleanup.
            }

            return new ProcessExecutionResult(-1, true, stdout.ToString(), stderr.ToString());
        }
    }
}
