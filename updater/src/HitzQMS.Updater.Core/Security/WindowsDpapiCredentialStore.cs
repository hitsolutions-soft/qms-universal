using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Security;

/// <summary>
/// Stores a dedicated per-installation updater credential under C:\ProgramData\HitzQMS\updater\vault\updater_credential.dpapi
/// using Windows DPAPI DataProtectionScope.CurrentUser (under NT AUTHORITY\SYSTEM in production).
/// Explicitly refuses branch ingestion keys, Supabase service_role credentials, and the QMS branch DPAPI vault path.
/// </summary>
public sealed class WindowsDpapiCredentialStore : IUpdateCredentialStore
{
    private static readonly byte[] UpdaterDpapiEntropy =
        Encoding.UTF8.GetBytes("hitzqms-universal-updater-credential-v1");

    private static readonly string[] ForbiddenTokenPrefixes =
    [
        "sb_secret_",
        "branch_ingest_",
        "qms_branch_ingest_",
        "service_role_"
    ];

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = false,
        PropertyNameCaseInsensitive = true
    };

    private readonly IOptions<UpdaterOptions> _options;
    private readonly ISystemIdentityGuard _identityGuard;

    public WindowsDpapiCredentialStore(
        IOptions<UpdaterOptions> options,
        ISystemIdentityGuard identityGuard)
    {
        _options = options;
        _identityGuard = identityGuard;
    }

    public async Task<UpdaterCredential?> LoadCredentialAsync(CancellationToken cancellationToken)
    {
        var opts = _options.Value;
        _identityGuard.EnsureSystemIdentityIfRequired(opts.EnforceSystemIdentity, "LoadUpdaterCredential");
        EnsureIsolatedUpdaterVaultPath(opts);

        var filePath = opts.CredentialVaultFilePath;
        if (!File.Exists(filePath))
        {
            return null;
        }

        var protectedBytes = await File.ReadAllBytesAsync(filePath, cancellationToken).ConfigureAwait(false);
        if (protectedBytes.Length == 0)
        {
            throw new CryptographicException("Updater DPAPI credential file is empty.");
        }

        var plaintextBytes = ProtectedData.Unprotect(
            protectedBytes,
            UpdaterDpapiEntropy,
            DataProtectionScope.CurrentUser);

        try
        {
            var credential = JsonSerializer.Deserialize<UpdaterCredential>(plaintextBytes, JsonOptions)
                ?? throw new InvalidDataException("Updater credential payload deserialized to null.");

            ValidateDedicatedUpdaterCredential(credential);
            return credential;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plaintextBytes);
        }
    }

    public async Task SaveCredentialAsync(UpdaterCredential credential, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(credential);

        var opts = _options.Value;
        _identityGuard.EnsureSystemIdentityIfRequired(opts.EnforceSystemIdentity, "SaveUpdaterCredential");
        EnsureIsolatedUpdaterVaultPath(opts);
        ValidateDedicatedUpdaterCredential(credential);

        WindowsAclHardener.TryHardenDirectory(opts.UpdaterRootDirectory);
        WindowsAclHardener.TryHardenDirectory(opts.VaultDirectory);

        var plaintextBytes = JsonSerializer.SerializeToUtf8Bytes(credential, JsonOptions);
        try
        {
            var protectedBytes = ProtectedData.Protect(
                plaintextBytes,
                UpdaterDpapiEntropy,
                DataProtectionScope.CurrentUser);

            var filePath = opts.CredentialVaultFilePath;
            var tempPath = $"{filePath}.{Guid.NewGuid():N}.tmp";
            await File.WriteAllBytesAsync(tempPath, protectedBytes, cancellationToken).ConfigureAwait(false);
            WindowsAclHardener.TryHardenFile(tempPath);
            File.Move(tempPath, filePath, overwrite: true);
            WindowsAclHardener.TryHardenFile(filePath);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plaintextBytes);
        }
    }

    public static void ValidateDedicatedUpdaterCredential(UpdaterCredential credential)
    {
        if (string.IsNullOrWhiteSpace(credential.InstallationId))
        {
            throw new ArgumentException("InstallationId is required for updater credential.", nameof(credential));
        }

        if (string.IsNullOrWhiteSpace(credential.UpdateToken) || credential.UpdateToken.Trim().Length < 24)
        {
            throw new ArgumentException("UpdateToken must be at least 24 characters.", nameof(credential));
        }

        if (!string.Equals(credential.KeyScope, UpdaterCredential.RequiredScope, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                $"UPDATER_CREDENTIAL_SCOPE_INVALID: Credential scope must be '{UpdaterCredential.RequiredScope}'. Do not reuse branch ingestion or database credentials.");
        }

        var token = credential.UpdateToken.Trim();
        foreach (var prefix in ForbiddenTokenPrefixes)
        {
            if (token.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException(
                    $"UPDATER_FORBIDDEN_CREDENTIAL_REUSE: Token matches forbidden prefix '{prefix}'. Updater must use a dedicated per-installation credential.");
            }
        }

        if (LooksLikeSupabaseServiceRoleJwt(token))
        {
            throw new InvalidOperationException(
                "UPDATER_FORBIDDEN_SERVICE_ROLE_KEY: Supabase service_role JWTs are strictly forbidden in the updater credential store.");
        }
    }

    private static void EnsureIsolatedUpdaterVaultPath(UpdaterOptions opts)
    {
        var updaterVaultFull = Path.GetFullPath(opts.CredentialVaultFilePath);
        var branchVaultFull = Path.GetFullPath(opts.QmsBranchVaultFilePath);

        if (string.Equals(updaterVaultFull, branchVaultFull, StringComparison.OrdinalIgnoreCase) ||
            updaterVaultFull.EndsWith("branch_installation.dpapi", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException(
                "UPDATER_VAULT_ISOLATION_VIOLATION: Updater credential vault must never point to QMS branch_installation.dpapi.");
        }
    }

    private static bool LooksLikeSupabaseServiceRoleJwt(string token)
    {
        var parts = token.Split('.');
        if (parts.Length != 3)
        {
            return false;
        }

        try
        {
            var payload = parts[1].Replace('-', '+').Replace('_', '/');
            switch (payload.Length % 4)
            {
                case 2: payload += "=="; break;
                case 3: payload += "="; break;
            }

            var bytes = Convert.FromBase64String(payload);
            using var doc = JsonDocument.Parse(bytes);
            if (doc.RootElement.TryGetProperty("role", out var roleProp))
            {
                var role = roleProp.GetString();
                if (string.Equals(role, "service_role", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(role, "supabase_admin", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
        }
        catch
        {
            // Not a valid JWT payload.
        }

        return false;
    }
}
