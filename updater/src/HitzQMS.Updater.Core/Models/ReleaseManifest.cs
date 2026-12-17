using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace HitzQMS.Updater.Core.Models;

[JsonConverter(typeof(JsonStringEnumConverter))]
public enum UpdateClassification
{
    Optional,
    Mandatory
}

public sealed record AuthenticodePublisherIdentity(
    [property: JsonPropertyName("subjectName")] string SubjectName,
    [property: JsonPropertyName("thumbprintSha256")] string? ThumbprintSha256 = null);

/// <summary>
/// Versioned release manifest verified via detached Ed25519 signature over its exact raw UTF-8 bytes.
/// </summary>
public sealed partial record ReleaseManifest
{
    public const string SupportedSchemaVersion = "1.0";
    public const string UniversalProductId = "com.hitzqms.universal";

    private static readonly HashSet<string> AllowedChannels = new(StringComparer.OrdinalIgnoreCase)
    {
        "stable",
        "pilot",
        "canary"
    };

    [JsonPropertyName("schemaVersion")]
    public required string SchemaVersion { get; init; }

    [JsonPropertyName("productId")]
    public required string ProductId { get; init; }

    [JsonPropertyName("releaseVersion")]
    public required string ReleaseVersion { get; init; }

    [JsonPropertyName("releaseChannel")]
    public required string ReleaseChannel { get; init; }

    [JsonPropertyName("minimumUpdaterVersion")]
    public required string MinimumUpdaterVersion { get; init; }

    [JsonPropertyName("packagePath")]
    public required string PackagePath { get; init; }

    [JsonPropertyName("sha512")]
    public required string Sha512 { get; init; }

    [JsonPropertyName("packageSizeBytes")]
    public required long PackageSizeBytes { get; init; }

    [JsonPropertyName("authenticodePublisher")]
    public required AuthenticodePublisherIdentity AuthenticodePublisher { get; init; }

    [JsonPropertyName("releaseTimestampUtc")]
    public required DateTimeOffset ReleaseTimestampUtc { get; init; }

    [JsonPropertyName("classification")]
    public required UpdateClassification Classification { get; init; }

    [JsonPropertyName("maxSupportedMigration")]
    public int? MaxSupportedMigration { get; init; }

    public IReadOnlyList<string> Validate(
        string expectedProductId,
        string expectedChannel,
        long maxPackageSizeBytes,
        DateTimeOffset nowUtc)
    {
        var errors = new List<string>();

        if (!string.Equals(SchemaVersion, SupportedSchemaVersion, StringComparison.Ordinal))
        {
            errors.Add($"Unsupported manifest schemaVersion '{SchemaVersion}'. Expected '{SupportedSchemaVersion}'.");
        }

        if (!string.Equals(ProductId, expectedProductId, StringComparison.Ordinal))
        {
            errors.Add($"Manifest productId '{ProductId}' does not match expected product '{expectedProductId}'.");
        }

        if (!SemanticVersion.TryParse(ReleaseVersion, out _))
        {
            errors.Add($"Manifest releaseVersion '{ReleaseVersion}' is not a valid semantic version.");
        }

        if (!AllowedChannels.Contains(ReleaseChannel))
        {
            errors.Add($"Manifest releaseChannel '{ReleaseChannel}' is not an allowed channel.");
        }
        else if (!string.Equals(ReleaseChannel, expectedChannel, StringComparison.OrdinalIgnoreCase))
        {
            errors.Add($"Manifest releaseChannel '{ReleaseChannel}' does not match configured channel '{expectedChannel}'.");
        }

        if (!SemanticVersion.TryParse(MinimumUpdaterVersion, out _))
        {
            errors.Add($"Manifest minimumUpdaterVersion '{MinimumUpdaterVersion}' is not a valid semantic version.");
        }

        if (!IsSafePackagePath(PackagePath))
        {
            errors.Add($"Manifest packagePath '{PackagePath}' failed safety validation.");
        }

        if (string.IsNullOrWhiteSpace(Sha512) || !Sha512HexRegex().IsMatch(Sha512))
        {
            errors.Add("Manifest sha512 must be a 128-character hexadecimal digest.");
        }

        if (PackageSizeBytes <= 0 || PackageSizeBytes > maxPackageSizeBytes)
        {
            errors.Add($"Manifest packageSizeBytes ({PackageSizeBytes}) must be between 1 and {maxPackageSizeBytes}.");
        }

        if (AuthenticodePublisher is null || string.IsNullOrWhiteSpace(AuthenticodePublisher.SubjectName))
        {
            errors.Add("Manifest authenticodePublisher.subjectName is required.");
        }
        else if (!string.IsNullOrWhiteSpace(AuthenticodePublisher.ThumbprintSha256) &&
                 !Sha256HexRegex().IsMatch(AuthenticodePublisher.ThumbprintSha256))
        {
            errors.Add("Manifest authenticodePublisher.thumbprintSha256 must be a 64-character hexadecimal SHA-256 digest when provided.");
        }

        if (ReleaseTimestampUtc == default || ReleaseTimestampUtc > nowUtc.AddHours(24))
        {
            errors.Add($"Manifest releaseTimestampUtc '{ReleaseTimestampUtc:O}' is invalid or unreasonably far in the future.");
        }

        if (MaxSupportedMigration.HasValue && MaxSupportedMigration.Value < 1)
        {
            errors.Add($"Manifest maxSupportedMigration ({MaxSupportedMigration.Value}) must be >= 1 when specified.");
        }

        return errors;
    }

    public static bool IsSafePackagePath(string? packagePath)
    {
        if (string.IsNullOrWhiteSpace(packagePath))
        {
            return false;
        }

        if (packagePath.Contains("..", StringComparison.Ordinal) ||
            packagePath.Contains('\\') ||
            packagePath.Contains(':') ||
            packagePath.StartsWith('/') ||
            packagePath.Any(char.IsControl))
        {
            return false;
        }

        return SafePackagePathRegex().IsMatch(packagePath);
    }

    [GeneratedRegex(@"^[0-9a-fA-F]{128}$", RegexOptions.CultureInvariant)]
    private static partial Regex Sha512HexRegex();

    [GeneratedRegex(@"^[0-9a-fA-F]{64}$", RegexOptions.CultureInvariant)]
    private static partial Regex Sha256HexRegex();

    [GeneratedRegex(@"^[A-Za-z0-9._/-]+\.(exe|msi)$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex SafePackagePathRegex();
}
