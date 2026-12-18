using System.Net;
using System.Text;
using HitzQMS.Updater.Core;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.Core.Services;
using HitzQMS.Updater.Tests.Helpers;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace HitzQMS.Updater.Tests;

/// <summary>Fake api.github.com plus its download redirects, recording every request.</summary>
internal sealed class FakeGitHub : HttpMessageHandler
{
    private readonly Dictionary<string, Func<HttpResponseMessage>> _routes = new(StringComparer.Ordinal);
    public List<HttpRequestMessage> Requests { get; } = [];

    public void Json(string url, string json) =>
        _routes[url] = () => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    public void Bytes(string url, byte[] bytes) =>
        _routes[url] = () => new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(bytes) };

    public void Status(string url, HttpStatusCode code) =>
        _routes[url] = () => new HttpResponseMessage(code);

    public void Redirect(string url, string location) =>
        _routes[url] = () =>
        {
            var r = new HttpResponseMessage(HttpStatusCode.Found);
            r.Headers.Location = new Uri(location);
            return r;
        };

    /// <summary>Publishes an asset the way GitHub serves it: browser_download_url redirects to storage.</summary>
    public string Asset(string tag, string name, byte[] bytes)
    {
        var link = $"https://github.com/hitsolutions-soft/qms-universal/releases/download/{tag}/{name}";
        var storage = $"https://release-assets.githubusercontent.com/{tag}/{name}?sig=short-lived";
        Redirect(link, storage);
        Bytes(storage, bytes);
        return link;
    }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Requests.Add(request);
        var key = request.RequestUri!.ToString();
        return Task.FromResult(_routes.TryGetValue(key, out var make) ? make() : new HttpResponseMessage(HttpStatusCode.NotFound));
    }
}

public sealed class GitHubReleasesUpdateSourceTests
{
    private const string Api = "https://api.github.com/repos/hitsolutions-soft/qms-universal";

    private static string ReleaseJson(string tag, bool prerelease, bool draft, IEnumerable<(string Name, string Url)> assets) =>
        "{\"tag_name\":\"" + tag + "\",\"prerelease\":" + (prerelease ? "true" : "false") + ",\"draft\":" + (draft ? "true" : "false") +
        ",\"assets\":[" + string.Join(",", assets.Select(a => "{\"name\":\"" + a.Name + "\",\"browser_download_url\":\"" + a.Url + "\"}")) + "]}";

    /// <summary>Publishes the harness's signed release as a GitHub release for <paramref name="channel"/>.</summary>
    private static List<(string, string)> PublishSignedRelease(FakeGitHub gh, UpdaterTestHarness h, string tag, string channel, byte[] installer, string installerName)
    {
        var s = h.MockServerState;
        return
        [
            (installerName, gh.Asset(tag, installerName, installer)),
            (GitHubReleaseAssets.ManifestName(channel), gh.Asset(tag, GitHubReleaseAssets.ManifestName(channel), s.LatestManifestRawBytes!)),
            (GitHubReleaseAssets.SignatureName(channel), gh.Asset(tag, GitHubReleaseAssets.SignatureName(channel), Encoding.UTF8.GetBytes(Convert.ToBase64String(s.LatestManifestSignatureBytes!) + "\n"))),
            (GitHubReleaseAssets.KeyIdName(channel), gh.Asset(tag, GitHubReleaseAssets.KeyIdName(channel), Encoding.UTF8.GetBytes(s.LatestManifestKeyId + "\n"))),
        ];
    }

    [Fact]
    public async Task Stable_Branch_Installs_The_Latest_Signed_GitHub_Release_End_To_End()
    {
        using var h = new UpdaterTestHarness(installedVersion: "2.0.0");
        var installer = h.SeedValidSignedRelease(releaseVersion: "2.1.0");
        var gh = new FakeGitHub();
        var assets = PublishSignedRelease(gh, h, "v2.1.0", "stable", installer, "HitzQMS-Setup-v2.1.0-x64.exe");
        gh.Json($"{Api}/releases/latest", ReleaseJson("v2.1.0", false, false, assets));

        var result = await h.BuildGitHubOrchestrator(gh).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, result.Outcome);
        Assert.Equal("2.1.0", result.TargetVersion);
        // Releases are public: the per-installation credential is never sent to GitHub.
        Assert.All(gh.Requests, r => Assert.Null(r.Headers.Authorization));
        Assert.All(gh.Requests, r => Assert.False(r.Headers.Contains("X-HitzQMS-Installation-Id")));
        Assert.All(gh.Requests, r => Assert.Equal("https", r.RequestUri!.Scheme));
    }

    [Theory]
    [InlineData(true, UpdateOutcome.FailedAuthenticode)]
    [InlineData(false, UpdateOutcome.InstalledAndVerified)]
    public async Task Installer_Without_Code_Signing_Certificate_Installs_Only_When_Allowed(bool requireAuthenticode, UpdateOutcome expected)
    {
        using var h = new UpdaterTestHarness(installedVersion: "2.0.0");
        h.AuthenticodeVerifier.ShouldSucceed = false; // no code-signing certificate on the installer
        h.Options.RequireAuthenticodeSignature = requireAuthenticode;
        var installer = h.SeedValidSignedRelease(releaseVersion: "2.1.0");
        var gh = new FakeGitHub();
        var assets = PublishSignedRelease(gh, h, "v2.1.0", "stable", installer, "HitzQMS-Setup-v2.1.0-x64.exe");
        gh.Json($"{Api}/releases/latest", ReleaseJson("v2.1.0", false, false, assets));

        var result = await h.BuildGitHubOrchestrator(gh).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(expected, result.Outcome);
    }

    [Fact]
    public async Task Without_Certificate_A_Swapped_Installer_Is_Still_Rejected_By_The_Signed_Checksum()
    {
        using var h = new UpdaterTestHarness(installedVersion: "2.0.0");
        h.AuthenticodeVerifier.ShouldSucceed = false;
        h.Options.RequireAuthenticodeSignature = false;
        var installer = h.SeedValidSignedRelease(releaseVersion: "2.1.0");
        var swapped = (byte[])installer.Clone();
        swapped[^1] ^= 0xFF; // same size, different content
        var gh = new FakeGitHub();
        var assets = PublishSignedRelease(gh, h, "v2.1.0", "stable", swapped, "HitzQMS-Setup-v2.1.0-x64.exe");
        gh.Json($"{Api}/releases/latest", ReleaseJson("v2.1.0", false, false, assets));

        var result = await h.BuildGitHubOrchestrator(gh).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedPackageIntegrity, result.Outcome);
        Assert.Empty(h.ProcessRunner.Invocations);
    }

    [Fact]
    public async Task Manifest_Signed_By_Another_Key_Is_Rejected_And_Nothing_Is_Downloaded()
    {
        using var h = new UpdaterTestHarness(installedVersion: "2.0.0");
        var installer = h.SeedValidSignedRelease(releaseVersion: "2.1.0");
        var forger = new TestEd25519KeyPair(h.SigningKeyPair.KeyId);
        h.MockServerState.LatestManifestSignatureBytes = forger.Sign(h.MockServerState.LatestManifestRawBytes!);
        var gh = new FakeGitHub();
        var assets = PublishSignedRelease(gh, h, "v2.1.0", "stable", installer, "HitzQMS-Setup-v2.1.0-x64.exe");
        gh.Json($"{Api}/releases/latest", ReleaseJson("v2.1.0", false, false, assets));

        var result = await h.BuildGitHubOrchestrator(gh).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.RejectedInvalidManifestSignature, result.Outcome);
        Assert.DoesNotContain(gh.Requests, r => r.RequestUri!.AbsolutePath.EndsWith(".exe", StringComparison.Ordinal));
    }

    [Fact]
    public async Task No_Published_Release_Counts_As_Up_To_Date()
    {
        using var h = new UpdaterTestHarness(installedVersion: "2.0.0");
        var gh = new FakeGitHub();
        gh.Status($"{Api}/releases/latest", HttpStatusCode.NotFound);

        var result = await h.BuildGitHubOrchestrator(gh).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.UpToDate, result.Outcome);
    }

    [Fact]
    public async Task GitHub_Rate_Limit_Is_A_Temporary_Outage_Not_A_Credential_Failure()
    {
        using var h = new UpdaterTestHarness(installedVersion: "2.0.0");
        var gh = new FakeGitHub();
        gh.Status($"{Api}/releases/latest", HttpStatusCode.Forbidden);

        var result = await h.BuildGitHubOrchestrator(gh).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.FailedServiceUnavailable, result.Outcome);
    }

    [Fact]
    public async Task Pilot_Channel_Takes_The_Newest_Prerelease_And_Skips_Drafts()
    {
        using var h = new UpdaterTestHarness(installedVersion: "2.0.0", channel: "pilot");
        var installer = h.SeedValidSignedRelease(releaseVersion: "2.2.0", channel: "pilot",
            packagePath: "releases/pilot/2.2.0/HitzQMS-Setup-v2.2.0-x64.exe");
        var gh = new FakeGitHub();
        var assets = PublishSignedRelease(gh, h, "v2.2.0", "pilot", installer, "HitzQMS-Setup-v2.2.0-x64.exe");
        gh.Json($"{Api}/releases?per_page=15",
            "[" + ReleaseJson("v9.9.9", true, true, []) + "," + ReleaseJson("v2.2.0", true, false, assets) + "]");

        var result = await h.BuildGitHubOrchestrator(gh).RunUpdateCycleAsync(CancellationToken.None);

        Assert.Equal(UpdateOutcome.InstalledAndVerified, result.Outcome);
        Assert.Equal("2.2.0", result.TargetVersion);
    }

    [Fact]
    public async Task Stable_Branch_Ignores_A_Release_That_Has_No_Stable_Manifest()
    {
        using var h = new UpdaterTestHarness(installedVersion: "2.0.0");
        var installer = h.SeedValidSignedRelease(releaseVersion: "2.2.0", channel: "pilot");
        var gh = new FakeGitHub();
        var assets = PublishSignedRelease(gh, h, "v2.2.0", "pilot", installer, "HitzQMS-Setup-v2.2.0-x64.exe");
        gh.Json($"{Api}/releases/latest", ReleaseJson("v2.2.0", false, false, assets));

        var result = await h.BuildGitHubOrchestrator(gh).RunUpdateCycleAsync(CancellationToken.None);

        Assert.NotEqual(UpdateOutcome.InstalledAndVerified, result.Outcome);
        Assert.Equal("RELEASE_ASSET_MISSING", result.ErrorCode);
    }

    [Fact]
    public async Task Redirect_To_A_Non_GitHub_Host_Is_Refused()
    {
        var gh = new FakeGitHub();
        gh.Redirect("https://github.com/x/y/releases/download/v1/a.json", "https://evil.example.com/a.json");
        var opts = new UpdaterOptions { GitHubApiBaseUrl = "https://api.github.com" };

        var ex = await Assert.ThrowsAsync<UpdaterControlPlaneException>(() =>
            new GitHubReleasesDownloadUrlClient(new HttpClient(gh), Microsoft.Extensions.Options.Options.Create(opts), StateWith("a.json", "https://github.com/x/y/releases/download/v1/a.json"))
                .RequestSignedDownloadUrlAsync(new SignedDownloadUrlRequest("i", "g", "releases/a.json", "1.0.0", new string('a', 128)), Credential(), CancellationToken.None));

        Assert.Equal("UPDATE_SOURCE_UNTRUSTED_HOST", ex.ErrorCode);
    }

    [Fact]
    public async Task Self_Provisioning_Store_Creates_One_Credential_And_Reuses_It()
    {
        using var h = new UpdaterTestHarness();
        File.Delete(h.Options.CredentialVaultFilePath);
        var dpapi = new WindowsDpapiCredentialStore(Microsoft.Extensions.Options.Options.Create(h.Options), new WindowsSystemIdentityGuard(() => h.SimulatedSid));
        var store = new SelfProvisioningCredentialStore(dpapi);

        var first = await store.LoadCredentialAsync(CancellationToken.None);
        var second = await store.LoadCredentialAsync(CancellationToken.None);

        Assert.NotNull(first);
        Assert.StartsWith("inst-", first!.InstallationId, StringComparison.Ordinal);
        Assert.Equal(first.InstallationId, second!.InstallationId);
        Assert.Equal(first.UpdateToken, second.UpdateToken);
    }

    [Fact]
    public void Production_Validation_For_GitHub_Releases()
    {
        var key = new TestEd25519KeyPair("release-key-prod-2026-v1");
        UpdaterOptions Make(string repo, string api) => new()
        {
            UseMockHttpServices = false,
            UpdateSource = UpdateSources.GitHubReleases,
            GitHubRepository = repo,
            GitHubApiBaseUrl = api,
            RequireCompletePostgreSqlBackup = true,
            PinnedEd25519PublicKeys = new(StringComparer.Ordinal) { [key.KeyId] = key.PublicKeyBase64 }
        };

        Assert.Empty(ProductionConfigurationValidator.Validate(Make("hitsolutions-soft/qms-universal", "https://api.github.com")));
        Assert.NotEmpty(ProductionConfigurationValidator.Validate(Make("not a repo", "https://api.github.com")));
        Assert.NotEmpty(ProductionConfigurationValidator.Validate(Make("o/r", "http://api.github.com")));
        Assert.NotEmpty(ProductionConfigurationValidator.Validate(new UpdaterOptions
        {
            UseMockHttpServices = false,
            UpdateSource = "Somewhere",
            PinnedEd25519PublicKeys = new(StringComparer.Ordinal) { [key.KeyId] = key.PublicKeyBase64 }
        }));
    }

    [Fact]
    public void Shipped_Production_Template_Uses_GitHub_Releases_And_Passes_Validation()
    {
        var template = Path.Combine(FindRepoRoot(), "updater", "config", "updater-config.production.template.json");
        using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(template));
        var opts = System.Text.Json.JsonSerializer.Deserialize<UpdaterOptions>(
            doc.RootElement.GetProperty(UpdaterOptions.SectionName).GetRawText(),
            new System.Text.Json.JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;

        Assert.True(opts.UsesGitHubReleases);
        Assert.Equal("hitsolutions-soft/qms-universal", opts.GitHubRepository);
        Assert.False(opts.UseMockHttpServices);
        // No code-signing certificate yet: the Ed25519-signed SHA-512 binds the installer instead.
        Assert.False(opts.RequireAuthenticodeSignature);
        Assert.Empty(ProductionConfigurationValidator.Validate(opts));
    }

    [Fact]
    public void Dependency_Injection_Picks_The_GitHub_Clients()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddHitzQmsUpdaterCore(o =>
        {
            o.UseMockHttpServices = true;
            o.UpdateSource = UpdateSources.GitHubReleases;
            o.GitHubRepository = "hitsolutions-soft/qms-universal";
        });
        using var sp = services.BuildServiceProvider();

        Assert.IsType<GitHubReleasesManifestClient>(sp.GetRequiredService<IUpdateManifestClient>());
        Assert.IsType<GitHubReleasesAuthorizationClient>(sp.GetRequiredService<IInstallationAuthorizationClient>());
        Assert.IsType<GitHubReleasesDownloadUrlClient>(sp.GetRequiredService<ISignedDownloadUrlClient>());
        Assert.IsType<LocalOnlyUpdateStatusReporter>(sp.GetRequiredService<IUpdateStatusReporter>());
        Assert.IsType<SelfProvisioningCredentialStore>(sp.GetRequiredService<IUpdateCredentialStore>());
    }

    private static GitHubReleaseState StateWith(string name, string url)
    {
        var s = new GitHubReleaseState();
        s.Set("v1", new Dictionary<string, Uri>(StringComparer.Ordinal) { [name] = new Uri(url) });
        return s;
    }

    private static UpdaterCredential Credential() => new() { InstallationId = "inst-x", UpdateToken = new string('t', 32) };

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "updater", "HitzQMS.Updater.sln")))
        {
            dir = dir.Parent;
        }

        return dir?.FullName ?? throw new InvalidOperationException("Repository root not found.");
    }
}
