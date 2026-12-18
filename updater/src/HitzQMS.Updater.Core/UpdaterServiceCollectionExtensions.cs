using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Mocks;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.Core.Services;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core;

public static class UpdaterServiceCollectionExtensions
{
    public const string ControlPlaneHttpClientName = "HitzQMS.Updater.ControlPlane";
    public const string LocalBackendHttpClientName = "HitzQMS.Updater.LocalBackend";

    public static IServiceCollection AddHitzQmsUpdaterCore(
        this IServiceCollection services,
        Action<UpdaterOptions>? configureOptions = null)
    {
        var optionsBuilder = services.AddOptions<UpdaterOptions>();
        if (configureOptions is not null)
        {
            optionsBuilder.Configure(configureOptions);
        }

        services.AddSingleton<IClock, SystemClock>();
        services.AddSingleton<ISystemIdentityGuard, WindowsSystemIdentityGuard>();
        services.AddSingleton<WindowsDpapiCredentialStore>();
        services.AddSingleton<IUpdateCredentialStore>(sp =>
        {
            var dpapi = sp.GetRequiredService<WindowsDpapiCredentialStore>();
            return sp.GetRequiredService<IOptions<UpdaterOptions>>().Value.UsesGitHubReleases
                ? new SelfProvisioningCredentialStore(dpapi)
                : dpapi;
        });
        services.AddSingleton<GitHubReleaseState>();
        services.AddSingleton<IManifestSignatureVerifier, Ed25519ManifestVerifier>();
        services.AddSingleton<IAuthenticodeVerifier, WindowsAuthenticodeVerifier>();
        services.AddSingleton<IPackageValidator, Sha512PackageValidator>();
        services.AddSingleton<IInstalledVersionProvider, InstalledVersionProvider>();
        services.AddSingleton<IStagingDirectoryManager, ProtectedStagingManager>();
        services.AddSingleton<IBackupOrchestrator, SafeBackupOrchestrator>();
        services.AddSingleton<IProcessRunner, SafeProcessRunner>();
        services.AddSingleton<IInstallerExecutor, SafeInstallerExecutor>();
        services.AddSingleton<ISafetyInvariantsGuard, SafetyInvariantsGuard>();
        services.AddSingleton<IUpdateAuditLog, JsonLinesUpdateAuditLog>();

        // M1 mock control plane state and HTTP handler (no production Supabase calls).
        services.AddSingleton<MockUpdateServerState>();
        services.AddSingleton<MockUpdateHttpMessageHandler>();

        services.AddHttpClient(ControlPlaneHttpClientName, client =>
        {
            client.Timeout = TimeSpan.FromSeconds(30);
        })
        .ConfigurePrimaryHttpMessageHandler(sp =>
        {
            var opts = sp.GetRequiredService<IOptions<UpdaterOptions>>().Value;
            if (opts.UseMockHttpServices)
            {
                return sp.GetRequiredService<MockUpdateHttpMessageHandler>();
            }

            ProductionConfigurationValidator.ValidateOrThrow(opts);
            return new SocketsHttpHandler
            {
                AllowAutoRedirect = false,
                SslOptions =
                {
                    EnabledSslProtocols = System.Security.Authentication.SslProtocols.Tls12 | System.Security.Authentication.SslProtocols.Tls13
                }
            };
        });

        services.AddHttpClient(LocalBackendHttpClientName, client =>
        {
            client.Timeout = TimeSpan.FromSeconds(5);
        });

        services.AddSingleton<IUpdateManifestClient>(sp => UsesGitHub(sp)
            ? new GitHubReleasesManifestClient(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(ControlPlaneHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>(),
                sp.GetRequiredService<GitHubReleaseState>())
            : new HttpUpdateManifestClient(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(ControlPlaneHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>()));

        services.AddSingleton<IInstallationAuthorizationClient>(sp => UsesGitHub(sp)
            ? new GitHubReleasesAuthorizationClient()
            : new HttpInstallationAuthorizationClient(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(ControlPlaneHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>()));

        services.AddSingleton<ISignedDownloadUrlClient>(sp => UsesGitHub(sp)
            ? new GitHubReleasesDownloadUrlClient(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(ControlPlaneHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>(),
                sp.GetRequiredService<GitHubReleaseState>())
            : new HttpSignedDownloadUrlClient(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(ControlPlaneHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>()));

        services.AddSingleton<IUpdateStatusReporter>(sp => UsesGitHub(sp)
            ? new LocalOnlyUpdateStatusReporter()
            : new HttpUpdateStatusReporter(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(ControlPlaneHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>()));

        services.AddSingleton<IPackageDownloader>(sp =>
            new HttpPackageDownloader(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(ControlPlaneHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>()));

        services.AddSingleton<IMaintenanceWindowDetector>(sp =>
            new QmsMaintenanceWindowDetector(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(LocalBackendHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>(),
                sp.GetRequiredService<IClock>()));

        services.AddSingleton<IHealthVerifier>(sp =>
            new QmsHealthVerifier(
                sp.GetRequiredService<IHttpClientFactory>().CreateClient(LocalBackendHttpClientName),
                sp.GetRequiredService<IOptions<UpdaterOptions>>(),
                sp.GetRequiredService<IClock>()));

        services.AddSingleton<UpdateOrchestrator>();

        return services;
    }

    private static bool UsesGitHub(IServiceProvider sp) =>
        sp.GetRequiredService<IOptions<UpdaterOptions>>().Value.UsesGitHubReleases;
}
