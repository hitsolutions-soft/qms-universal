using System.Security.Cryptography;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.Core.Services;
using HitzQMS.Updater.ReleaseTool;
using Microsoft.Extensions.Options;

if (args.Length == 0 || args[0] is "-h" or "--help")
{
    Console.WriteLine("HitzQMS.Updater.ReleaseTool");
    Console.WriteLine("Commands:");
    Console.WriteLine("  manifest-sign    --installer <path> --version <semver> --channel <stable|pilot|canary> --min-updater <semver>");
    Console.WriteLine("                   --package-path <storage-path> --publisher-subject <dn> [--publisher-thumbprint <sha256>]");
    Console.WriteLine("                   --classification <optional|mandatory> --key-id <id> --out-manifest <file> --out-sig <file>");
    Console.WriteLine("                   [--pinned-pubkey <b64>] [--skip-authenticode-dev]");
    Console.WriteLine("                   (Reads 32-byte Base64 Ed25519 private seed ONLY from HITZQMS_ED25519_PRIVATE_KEY_B64 env var)");
    Console.WriteLine("  manifest-verify  --manifest <file> --sig <file> --key-id <id> --pubkey <b64> --channel <ch> --installer <path>");
    Console.WriteLine("  publish          --api-url <https-url> --manifest <file> --sig <file> --key-id <id> --stage <pilot|limited|stable>");
    Console.WriteLine("                   --percentage <0-100> --approved-by <actor> (Reads publisher credentials from env vars)");
    return 0;
}

var command = args[0].ToLowerInvariant();
var map = ParseArgs(args.Skip(1).ToArray());

try
{
    switch (command)
    {
        case "manifest-sign":
        {
            var privateSeedB64 = Environment.GetEnvironmentVariable("HITZQMS_ED25519_PRIVATE_KEY_B64");
            if (string.IsNullOrWhiteSpace(privateSeedB64))
            {
                Console.Error.WriteLine("ERROR: HITZQMS_ED25519_PRIVATE_KEY_B64 environment variable is not set. Private keys must never be stored in the repository.");
                return 2;
            }

            var seedBytes = Convert.FromBase64String(privateSeedB64.Trim());
            try
            {
                var svc = new ReleaseSigningService(new WindowsAuthenticodeVerifier(), new SystemClock());
                var classification = Enum.Parse<UpdateClassification>(GetRequired(map, "--classification"), ignoreCase: true);
                var pub = new AuthenticodePublisherIdentity(
                    GetRequired(map, "--publisher-subject"),
                    map.GetValueOrDefault("--publisher-thumbprint"));

                var signed = await svc.BuildAndSignManifestAsync(
                    new ReleaseSigningRequest(
                        InstallerFilePath: GetRequired(map, "--installer"),
                        ReleaseVersion: GetRequired(map, "--version"),
                        ReleaseChannel: GetRequired(map, "--channel"),
                        MinimumUpdaterVersion: GetRequired(map, "--min-updater"),
                        PackagePath: GetRequired(map, "--package-path"),
                        ExpectedAuthenticodePublisher: pub,
                        Classification: classification,
                        SigningKeyId: GetRequired(map, "--key-id"),
                        Ed25519PrivateKeySeed32Bytes: seedBytes,
                        PinnedPublicKeyBase64: map.GetValueOrDefault("--pinned-pubkey"),
                        RequireAuthenticodeVerification: !map.ContainsKey("--skip-authenticode-dev")),
                    CancellationToken.None);

                await File.WriteAllBytesAsync(GetRequired(map, "--out-manifest"), signed.RawManifestBytes);
                await File.WriteAllTextAsync(GetRequired(map, "--out-sig"), Convert.ToBase64String(signed.DetachedSignatureBytes));

                Console.WriteLine($"Signed manifest written. Version={signed.Manifest.ReleaseVersion}, SHA512={signed.Manifest.Sha512}, KeyId={signed.SigningKeyId}, PublicKey={signed.DerivedPublicKeyBase64}");
                return 0;
            }
            finally
            {
                CryptographicOperations.ZeroMemory(seedBytes);
            }
        }

        case "manifest-verify":
        {
            var rawBytes = await File.ReadAllBytesAsync(GetRequired(map, "--manifest"));
            var sigB64 = (await File.ReadAllTextAsync(GetRequired(map, "--sig"))).Trim();
            var keyId = GetRequired(map, "--key-id");
            var pubKeyB64 = GetRequired(map, "--pubkey");
            var channel = GetRequired(map, "--channel");

            var opts = Options.Create(new UpdaterOptions
            {
                PinnedEd25519PublicKeys = new Dictionary<string, string>(StringComparer.Ordinal) { [keyId] = pubKeyB64 }
            });

            var verifier = new Ed25519ManifestVerifier(opts, new SystemClock());
            var result = verifier.VerifyAndParse(
                new SignedManifestEnvelope(rawBytes, Convert.FromBase64String(sigB64), keyId, "local-file"),
                ReleaseManifest.UniversalProductId,
                channel,
                2L * 1024L * 1024L * 1024L);

            if (!result.IsValid || result.Manifest is null)
            {
                Console.Error.WriteLine($"VERIFY FAILED ({result.FailureCode}): {result.FailureReason}");
                return 3;
            }

            if (map.TryGetValue("--installer", out var installerPath))
            {
                await using var fs = File.OpenRead(installerPath);
                var actualSha512 = Convert.ToHexString(await SHA512.HashDataAsync(fs)).ToLowerInvariant();
                if (!string.Equals(actualSha512, result.Manifest.Sha512, StringComparison.OrdinalIgnoreCase))
                {
                    Console.Error.WriteLine("VERIFY FAILED: Installer SHA-512 does not match signed manifest.");
                    return 4;
                }
            }

            Console.WriteLine($"VERIFY OK: Version={result.Manifest.ReleaseVersion}, Channel={result.Manifest.ReleaseChannel}, KeyId={keyId}");
            return 0;
        }

        default:
            Console.Error.WriteLine($"Unknown command '{command}'.");
            return 1;
    }
}
catch (Exception ex)
{
    Console.Error.WriteLine($"ERROR: {ex.Message}");
    return 1;
}

static Dictionary<string, string> ParseArgs(string[] rawArgs)
{
    var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    for (var i = 0; i < rawArgs.Length; i++)
    {
        var key = rawArgs[i];
        if (!key.StartsWith("--", StringComparison.Ordinal)) continue;
        if (i + 1 < rawArgs.Length && !rawArgs[i + 1].StartsWith("--", StringComparison.Ordinal))
        {
            result[key] = rawArgs[++i];
        }
        else
        {
            result[key] = "true";
        }
    }
    return result;
}

static string GetRequired(Dictionary<string, string> map, string key) =>
    map.TryGetValue(key, out var val) && !string.IsNullOrWhiteSpace(val)
        ? val
        : throw new ArgumentException($"Missing required argument '{key}'.");
