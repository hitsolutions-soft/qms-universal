using HitzQMS.Updater.Core.Configuration;

namespace HitzQMS.Updater.Core.Security;

/// <summary>
/// Enforces production security posture when UseMockHttpServices is false:
/// pinned valid Ed25519 public keys, HTTPS endpoint, NT AUTHORITY\SYSTEM identity,
/// and verified complete PostgreSQL backup requirement.
/// </summary>
public static class ProductionConfigurationValidator
{
    public static IReadOnlyList<string> Validate(UpdaterOptions options)
    {
        var errors = new List<string>();
        if (options.UseMockHttpServices)
        {
            return errors;
        }

        if (options.UsesGitHubReleases)
        {
            if (string.IsNullOrWhiteSpace(options.GitHubRepository) ||
                !System.Text.RegularExpressions.Regex.IsMatch(options.GitHubRepository.Trim(), @"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"))
            {
                errors.Add("GitHubReleases update source requires GitHubRepository as 'owner/name'.");
            }

            if (!Uri.TryCreate(options.GitHubApiBaseUrl, UriKind.Absolute, out var ghApi) ||
                !string.Equals(ghApi.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            {
                errors.Add("GitHubApiBaseUrl must be a valid HTTPS URI.");
            }
        }
        else if (!string.Equals(options.UpdateSource, UpdateSources.ControlPlane, StringComparison.OrdinalIgnoreCase))
        {
            errors.Add($"Unknown UpdateSource '{options.UpdateSource}' (use ControlPlane or GitHubReleases).");
        }
        else if (!Uri.TryCreate(options.UpdateApiBaseUrl, UriKind.Absolute, out var apiUri) ||
            !string.Equals(apiUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            errors.Add("Production UpdateApiBaseUrl must be a valid HTTPS URI.");
        }
        else if (apiUri.Host.EndsWith(".invalid", StringComparison.OrdinalIgnoreCase))
        {
            errors.Add("Production UpdateApiBaseUrl cannot use placeholder '.invalid' domain.");
        }

        if (!options.EnforceSystemIdentity)
        {
            errors.Add("Production updater must set EnforceSystemIdentity=true (NT AUTHORITY\\SYSTEM).");
        }

        if (!options.RequireCompletePostgreSqlBackup)
        {
            errors.Add("Production updater must set RequireCompletePostgreSqlBackup=true.");
        }

        if (options.PinnedEd25519PublicKeys is null || options.PinnedEd25519PublicKeys.Count == 0)
        {
            errors.Add("Production updater requires at least one pinned Ed25519 public key.");
        }
        else
        {
            foreach (var (keyId, b64) in options.PinnedEd25519PublicKeys)
            {
                if (string.IsNullOrWhiteSpace(keyId) || string.IsNullOrWhiteSpace(b64))
                {
                    errors.Add($"Pinned Ed25519 key entry '{keyId}' is empty.");
                    continue;
                }

                try
                {
                    var raw = Convert.FromBase64String(b64.Trim());
                    if (raw.Length != 32)
                    {
                        errors.Add($"Pinned Ed25519 key '{keyId}' must decode to exactly 32 bytes (got {raw.Length}).");
                    }
                }
                catch (FormatException)
                {
                    errors.Add($"Pinned Ed25519 key '{keyId}' is not valid Base64.");
                }
            }
        }

        return errors;
    }

    public static void ValidateOrThrow(UpdaterOptions options)
    {
        var errors = Validate(options);
        if (errors.Count > 0)
        {
            throw new InvalidOperationException(
                "PRODUCTION_UPDATER_CONFIG_INVALID: " + string.Join(" ", errors));
        }
    }
}
