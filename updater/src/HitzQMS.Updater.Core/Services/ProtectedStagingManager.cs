using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Security;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

public sealed class ProtectedStagingManager : IStagingDirectoryManager
{
    private readonly IOptions<UpdaterOptions> _options;
    private readonly ISystemIdentityGuard _identityGuard;

    public ProtectedStagingManager(
        IOptions<UpdaterOptions> options,
        ISystemIdentityGuard identityGuard)
    {
        _options = options;
        _identityGuard = identityGuard;
    }

    public string EnsureProtectedStagingDirectory()
    {
        var opts = _options.Value;
        _identityGuard.EnsureSystemIdentityIfRequired(opts.EnforceSystemIdentity, "PrepareStagingDirectory");

        WindowsAclHardener.TryHardenDirectory(opts.UpdaterRootDirectory);
        WindowsAclHardener.TryHardenDirectory(opts.StagingDirectory);
        WindowsAclHardener.TryHardenDirectory(opts.RetainedInstallersDirectory);
        return opts.StagingDirectory;
    }

    public async Task<string> RetainVerifiedInstallerAsync(
        string verifiedInstallerPath,
        string version,
        CancellationToken cancellationToken)
    {
        var opts = _options.Value;
        EnsureProtectedStagingDirectory();

        var sanitizedVersion = SanitizeFileToken(version);
        var ext = Path.GetExtension(verifiedInstallerPath);
        if (string.IsNullOrWhiteSpace(ext))
        {
            ext = ".exe";
        }

        var retainedFileName = $"HitzQMS-Setup-v{sanitizedVersion}-{DateTimeOffset.UtcNow:yyyyMMddHHmmss}{ext}";
        var destinationPath = Path.Combine(opts.RetainedInstallersDirectory, retainedFileName);

        await using (var src = new FileStream(verifiedInstallerPath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, true))
        await using (var dst = new FileStream(destinationPath, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true))
        {
            await src.CopyToAsync(dst, cancellationToken).ConfigureAwait(false);
        }

        WindowsAclHardener.TryHardenFile(destinationPath);
        PruneOldRetainedInstallers(opts.RetainedInstallersDirectory, Math.Max(1, opts.RetainedInstallerCount));
        return destinationPath;
    }

    public string? GetLatestRetainedInstallerPath()
    {
        var dir = _options.Value.RetainedInstallersDirectory;
        if (!Directory.Exists(dir))
        {
            return null;
        }

        return Directory.EnumerateFiles(dir, "HitzQMS-Setup-*")
            .Select(p => new FileInfo(p))
            .OrderByDescending(f => f.LastWriteTimeUtc)
            .Select(f => f.FullName)
            .FirstOrDefault();
    }

    public void CleanupFailedStagingArtifact(string? stagedFilePath)
    {
        if (string.IsNullOrWhiteSpace(stagedFilePath))
        {
            return;
        }

        try
        {
            var fullStagingDir = Path.GetFullPath(_options.Value.StagingDirectory)
                .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
            var fullTarget = Path.GetFullPath(stagedFilePath);

            // Never delete anything outside the staging directory.
            if (fullTarget.StartsWith(fullStagingDir, StringComparison.OrdinalIgnoreCase) && File.Exists(fullTarget))
            {
                File.Delete(fullTarget);
            }
        }
        catch
        {
            // Best-effort cleanup of failed staging files.
        }
    }

    private static void PruneOldRetainedInstallers(string retainedDir, int keepCount)
    {
        var files = Directory.EnumerateFiles(retainedDir, "HitzQMS-Setup-*")
            .Select(p => new FileInfo(p))
            .OrderByDescending(f => f.LastWriteTimeUtc)
            .Skip(keepCount)
            .ToList();

        foreach (var stale in files)
        {
            try
            {
                stale.Delete();
            }
            catch
            {
                // Non-fatal.
            }
        }
    }

    private static string SanitizeFileToken(string value)
    {
        var chars = value.Select(c => char.IsLetterOrDigit(c) || c is '.' or '-' or '_' ? c : '_').ToArray();
        return new string(chars);
    }
}
