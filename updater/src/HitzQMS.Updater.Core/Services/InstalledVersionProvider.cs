using System.Diagnostics;
using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;
using Microsoft.Win32;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Resolves the genuine installed QMS Universal version, update channel, and operational cloud-sync status.
/// Matches QMS Universal's authoritative Uninstall Registry + executable verification contract.
/// Operational cloud sync being disabled (QMS_DISABLE_CLOUD_SYNC=1) NEVER disables the updater.
/// </summary>
public sealed class InstalledVersionProvider : IInstalledVersionProvider
{
    private static readonly string[] ExpectedExecutableNames = ["Hospital-QMS.exe", "HitzQMS.exe"];
    private static readonly string[] ProductNameHints = ["HitzQMS"];

    private readonly IOptions<UpdaterOptions> _options;

    public InstalledVersionProvider(IOptions<UpdaterOptions> options)
    {
        _options = options;
    }

    public async Task<InstalledInstallationInfo> GetInstalledInfoAsync(CancellationToken cancellationToken)
    {
        var opts = _options.Value;
        var cloudSyncDisabled = await IsOperationalCloudSyncDisabledAsync(opts.QmsEnvFilePath, cancellationToken).ConfigureAwait(false);
        var (highestMigrationNum, highestMigrationFile) = await TryReadRuntimeSchemaMarkerAsync(
            opts.QmsRuntimeConfigPath,
            opts.QmsPgDataDirectory,
            cancellationToken).ConfigureAwait(false);

        if (!string.IsNullOrWhiteSpace(opts.InstalledVersionOverrideForTesting))
        {
            return new InstalledInstallationInfo(
                opts.ProductId,
                opts.InstalledVersionOverrideForTesting.Trim(),
                opts.UpdateChannel,
                opts.UpdaterVersion,
                null,
                "override:testing",
                cloudSyncDisabled,
                highestMigrationNum,
                highestMigrationFile);
        }

        // 1. Authoritative Windows Uninstall Registry entries backed by genuine executable on disk.
        var fromRegistry = TryReadFromUninstallRegistry(opts.ProductId);
        if (fromRegistry is not null)
        {
            return new InstalledInstallationInfo(
                opts.ProductId,
                fromRegistry.Value.Version,
                opts.UpdateChannel,
                opts.UpdaterVersion,
                fromRegistry.Value.InstallPath,
                fromRegistry.Value.Source,
                cloudSyncDisabled,
                highestMigrationNum,
                highestMigrationFile);
        }

        // 2. Check standard packaged install locations.
        string[] standardDirs = [@"C:\Program Files\HitzQMS", @"C:\Program Files\Hospital-QMS"];
        foreach (var dir in standardDirs)
        {
            var exePath = FindExecutableInDir(dir);
            if (exePath is not null)
            {
                var exeVer = TryReadExecutableVersion(exePath);
                if (!string.IsNullOrWhiteSpace(exeVer))
                {
                    return new InstalledInstallationInfo(
                        opts.ProductId,
                        exeVer,
                        opts.UpdateChannel,
                        opts.UpdaterVersion,
                        dir,
                        $"exe:{exePath}",
                        cloudSyncDisabled,
                        highestMigrationNum,
                        highestMigrationFile);
                }
            }
        }

        // 3. Fallback diagnostic marker from qms-runtime.json if present.
        var fromRuntime = await TryReadRuntimeJsonVersionAsync(opts.QmsRuntimeConfigPath, cancellationToken).ConfigureAwait(false);
        return new InstalledInstallationInfo(
            opts.ProductId,
            fromRuntime ?? "0.0.0",
            opts.UpdateChannel,
            opts.UpdaterVersion,
            null,
            fromRuntime is not null ? "runtime-json" : "uninstalled",
            cloudSyncDisabled,
            highestMigrationNum,
            highestMigrationFile);
    }

    public static async Task<bool> IsOperationalCloudSyncDisabledAsync(string envFilePath, CancellationToken cancellationToken)
    {
        if (string.Equals(Environment.GetEnvironmentVariable("QMS_DISABLE_CLOUD_SYNC")?.Trim(), "1", StringComparison.Ordinal))
        {
            return true;
        }

        if (!File.Exists(envFilePath))
        {
            return false;
        }

        try
        {
            var lines = await File.ReadAllLinesAsync(envFilePath, cancellationToken).ConfigureAwait(false);
            foreach (var rawLine in lines)
            {
                var line = rawLine.Trim();
                if (line.Length == 0 || line.StartsWith('#'))
                {
                    continue;
                }

                var sep = line.IndexOf('=');
                if (sep <= 0)
                {
                    continue;
                }

                var key = line[..sep].Trim();
                var value = line[(sep + 1)..].Trim().Trim('"', '\'');
                if (string.Equals(key, "QMS_DISABLE_CLOUD_SYNC", StringComparison.OrdinalIgnoreCase))
                {
                    return string.Equals(value, "1", StringComparison.Ordinal) ||
                           string.Equals(value, "true", StringComparison.OrdinalIgnoreCase);
                }
            }
        }
        catch
        {
            // Non-fatal diagnostic read.
        }

        return false;
    }

    private static (string Version, string InstallPath, string Source)? TryReadFromUninstallRegistry(string appId)
    {
        const string uninstallSubKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall";
        (RegistryHive Hive, RegistryView View, string Label)[] views =
        [
            (RegistryHive.LocalMachine, RegistryView.Registry64, "HKLM\\64"),
            (RegistryHive.LocalMachine, RegistryView.Registry32, "HKLM\\32"),
            (RegistryHive.CurrentUser, RegistryView.Registry64, "HKCU\\64"),
            (RegistryHive.CurrentUser, RegistryView.Registry32, "HKCU\\32")
        ];

        (SemanticVersion Parsed, string Version, string InstallPath, string Source)? best = null;

        foreach (var (hive, view, label) in views)
        {
            try
            {
                using var baseKey = RegistryKey.OpenBaseKey(hive, view);
                using var uninstall = baseKey.OpenSubKey(uninstallSubKey);
                if (uninstall is null)
                {
                    continue;
                }

                foreach (var subKeyName in uninstall.GetSubKeyNames())
                {
                    using var sub = uninstall.OpenSubKey(subKeyName);
                    if (sub is null)
                    {
                        continue;
                    }

                    var displayName = sub.GetValue("DisplayName") as string;
                    var displayVersion = sub.GetValue("DisplayVersion") as string;
                    var installLocation = sub.GetValue("InstallLocation") as string;

                    var isMatch =
                        (!string.IsNullOrWhiteSpace(appId) && subKeyName.Contains(appId, StringComparison.OrdinalIgnoreCase)) ||
                        (!string.IsNullOrWhiteSpace(displayName) && ProductNameHints.Any(h => string.Equals(displayName.Trim(), h, StringComparison.OrdinalIgnoreCase)));

                    if (!isMatch)
                    {
                        continue;
                    }

                    var exePath = FindExecutableInDir(installLocation);
                    if (exePath is null)
                    {
                        continue;
                    }

                    var rawVersion = !string.IsNullOrWhiteSpace(displayVersion)
                        ? NormalizeThreePartVersion(displayVersion)
                        : TryReadExecutableVersion(exePath);

                    if (SemanticVersion.TryParse(rawVersion, out var parsed) && parsed is not null)
                    {
                        if (best is null || parsed > best.Value.Parsed)
                        {
                            best = (parsed, parsed.ToString(), Path.GetDirectoryName(exePath)!, $"registry:{label}\\{subKeyName}");
                        }
                    }
                }
            }
            catch
            {
                // Continue scanning other registry views.
            }
        }

        return best is null ? null : (best.Value.Version, best.Value.InstallPath, best.Value.Source);
    }

    private static string? FindExecutableInDir(string? dir)
    {
        if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir))
        {
            return null;
        }

        foreach (var exe in ExpectedExecutableNames)
        {
            var candidate = Path.Combine(dir.Trim(), exe);
            if (File.Exists(candidate))
            {
                return candidate;
            }
        }

        return null;
    }

    private static string? TryReadExecutableVersion(string exePath)
    {
        try
        {
            var info = FileVersionInfo.GetVersionInfo(exePath);
            var raw = !string.IsNullOrWhiteSpace(info.ProductVersion) ? info.ProductVersion : info.FileVersion;
            return NormalizeThreePartVersion(raw);
        }
        catch
        {
            return null;
        }
    }

    private static string? NormalizeThreePartVersion(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return null;
        }

        var trimmed = raw.Trim();
        var plusIdx = trimmed.IndexOf('+');
        if (plusIdx > 0)
        {
            trimmed = trimmed[..plusIdx];
        }

        var parts = trimmed.Split('.').ToList();
        while (parts.Count > 3 && parts[^1] == "0")
        {
            parts.RemoveAt(parts.Count - 1);
        }

        return string.Join('.', parts);
    }

    private static async Task<(int? HighestNumber, string? HighestFilename)> TryReadRuntimeSchemaMarkerAsync(
        string runtimePath,
        string pgDataDir,
        CancellationToken cancellationToken)
    {
        var hasPgData = !string.IsNullOrWhiteSpace(pgDataDir) &&
                        File.Exists(Path.Combine(pgDataDir, "PG_VERSION"));
        if (!hasPgData || string.IsNullOrWhiteSpace(runtimePath) || !File.Exists(runtimePath))
        {
            return (null, null);
        }

        try
        {
            var json = await File.ReadAllTextAsync(runtimePath, cancellationToken).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(json);
            int? num = null;
            string? file = null;
            if (doc.RootElement.TryGetProperty("highestAppliedMigrationNumber", out var numProp) &&
                numProp.ValueKind == JsonValueKind.Number &&
                numProp.TryGetInt32(out var parsedNum) &&
                parsedNum > 0)
            {
                num = parsedNum;
            }
            if (doc.RootElement.TryGetProperty("highestAppliedMigration", out var fileProp) &&
                fileProp.ValueKind == JsonValueKind.String)
            {
                file = fileProp.GetString()?.Trim();
            }
            return (num, file);
        }
        catch
        {
            return (null, null);
        }
    }

    private static async Task<string?> TryReadRuntimeJsonVersionAsync(string runtimePath, CancellationToken cancellationToken)
    {
        if (!File.Exists(runtimePath))
        {
            return null;
        }

        try
        {
            var json = await File.ReadAllTextAsync(runtimePath, cancellationToken).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.TryGetProperty("version", out var versionProp))
            {
                return NormalizeThreePartVersion(versionProp.GetString());
            }
        }
        catch
        {
            // Ignore malformed runtime JSON.
        }

        return null;
    }
}
