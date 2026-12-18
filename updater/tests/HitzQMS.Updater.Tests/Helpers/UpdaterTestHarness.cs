using System.Net;
using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Mocks;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.Core.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Tests.Helpers;

public sealed class FakeClock : IClock
{
    public DateTimeOffset UtcNow { get; set; } = new(2026, 12, 9, 2, 30, 0, TimeSpan.Zero);
    public DateTimeOffset LocalNow { get; set; } = new(2026, 12, 9, 2, 30, 0, TimeSpan.FromHours(5));
    public List<TimeSpan> Delays { get; } = [];

    public Task DelayAsync(TimeSpan delay, CancellationToken cancellationToken)
    {
        Delays.Add(delay);
        UtcNow = UtcNow.Add(delay);
        LocalNow = LocalNow.Add(delay);
        return Task.CompletedTask;
    }
}

public sealed class ConfigurableAuthenticodeVerifier : IAuthenticodeVerifier
{
    public bool ShouldSucceed { get; set; } = true;
    public string SignerSubject { get; set; } = "CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK";
    public string SignerThumbprintSha256 { get; set; } = new('a', 64);
    public string? FailureCode { get; set; }
    public string? FailureReason { get; set; }

    public AuthenticodeVerificationResult VerifyFile(string filePath, AuthenticodePublisherIdentity expectedPublisher)
    {
        if (!ShouldSucceed)
        {
            return new AuthenticodeVerificationResult(
                false,
                SignerSubject,
                SignerThumbprintSha256,
                FailureCode ?? "AUTHENTICODE_UNTRUSTED",
                FailureReason ?? "Authenticode signature untrusted in test.");
        }

        if (!WindowsAuthenticodeVerifier.MatchesPublisherSubject(SignerSubject, expectedPublisher.SubjectName))
        {
            return new AuthenticodeVerificationResult(
                false,
                SignerSubject,
                SignerThumbprintSha256,
                "AUTHENTICODE_PUBLISHER_MISMATCH",
                $"Publisher '{SignerSubject}' does not match expected '{expectedPublisher.SubjectName}'.");
        }

        if (!string.IsNullOrWhiteSpace(expectedPublisher.ThumbprintSha256) &&
            !string.Equals(SignerThumbprintSha256, expectedPublisher.ThumbprintSha256, StringComparison.OrdinalIgnoreCase))
        {
            return new AuthenticodeVerificationResult(
                false,
                SignerSubject,
                SignerThumbprintSha256,
                "AUTHENTICODE_THUMBPRINT_MISMATCH",
                "Thumbprint mismatch.");
        }

        return new AuthenticodeVerificationResult(true, SignerSubject, SignerThumbprintSha256, null, null);
    }
}

public sealed class FakeProcessRunner : IProcessRunner
{
    public List<(string FileName, IReadOnlyList<string> Arguments)> Invocations { get; } = [];
    public Func<string, IReadOnlyList<string>, ProcessExecutionResult>? Handler { get; set; }

    public Task<ProcessExecutionResult> RunAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        string workingDirectory,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        Invocations.Add((fileName, arguments));
        var result = Handler is not null
            ? Handler(fileName, arguments)
            : new ProcessExecutionResult(0, false, "Installer OK", string.Empty);
        return Task.FromResult(result);
    }
}

public sealed class MockLocalBackendHttpHandler : HttpMessageHandler
{
    public bool BackendReachable { get; set; } = true;
    public bool BackendHealthy { get; set; } = true;
    public bool DatabaseConnected { get; set; } = true;
    public bool? MigrationsReady { get; set; }
    public string? HealthStatusOverride { get; set; }
    public string ReportedVersion { get; set; } = "2.1.0";
    public int WaitingTickets { get; set; }
    public int ActiveCounters { get; set; }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (!BackendReachable)
        {
            throw new HttpRequestException("Simulated local QMS backend unreachable.");
        }

        var path = request.RequestUri?.AbsolutePath ?? string.Empty;

        if (path.EndsWith("/api/system/status", StringComparison.OrdinalIgnoreCase))
        {
            var payload = JsonSerializer.Serialize(new
            {
                totalTickets = WaitingTickets + 10,
                waitingTickets = WaitingTickets,
                activeCounters = ActiveCounters,
                totalCounters = 4,
                systemStatus = "running"
            });
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(payload, Encoding.UTF8, "application/json")
            });
        }

        if (path.EndsWith("/api/health/database", StringComparison.OrdinalIgnoreCase))
        {
            var payload = JsonSerializer.Serialize(new
            {
                provider = "local_postgresql",
                status = DatabaseConnected ? "CONNECTED" : "DISCONNECTED",
                connected = DatabaseConnected
            });
            return Task.FromResult(new HttpResponseMessage(DatabaseConnected ? HttpStatusCode.OK : HttpStatusCode.ServiceUnavailable)
            {
                Content = new StringContent(payload, Encoding.UTF8, "application/json")
            });
        }

        if (path.EndsWith("/api/health", StringComparison.OrdinalIgnoreCase))
        {
            var isIncompatible = string.Equals(HealthStatusOverride, "incompatible_schema", StringComparison.OrdinalIgnoreCase);
            var statusCode = (!isIncompatible && BackendHealthy && DatabaseConnected) ? HttpStatusCode.OK : HttpStatusCode.ServiceUnavailable;
            var payload = JsonSerializer.Serialize(new
            {
                app = "hospital-qms",
                service = "HitzQMS",
                version = ReportedVersion,
                status = HealthStatusOverride ?? (BackendHealthy && DatabaseConnected ? "ok" : "degraded"),
                migrationsReady = MigrationsReady ?? (!isIncompatible),
                message = isIncompatible ? "Startup blocked: database contains newer unsupported migrations" : "Server running",
                databaseStatus = DatabaseConnected ? "CONNECTED" : "DISCONNECTED",
                db = new { connected = DatabaseConnected, provider = "local_postgresql", port = 5435 }
            });
            return Task.FromResult(new HttpResponseMessage(statusCode)
            {
                Content = new StringContent(payload, Encoding.UTF8, "application/json")
            });
        }

        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
    }
}

/// <summary>
/// Fully isolated temporary test environment simulating ProgramData\HitzQMS, pgdata, transactional outbox markers,
/// existing QMS DPAPI branch vault, updater DPAPI credential, mock control plane, and mock local QMS backend.
/// </summary>
public sealed class UpdaterTestHarness : IDisposable
{
    public string RootTempDir { get; }
    public string QmsProgramDataDir { get; }
    public string UpdaterRootDir { get; }
    public TestEd25519KeyPair SigningKeyPair { get; }
    public UpdaterOptions Options { get; }
    public FakeClock Clock { get; }
    public MockUpdateServerState MockServerState { get; }
    public MockLocalBackendHttpHandler LocalBackendHandler { get; }
    public ConfigurableAuthenticodeVerifier AuthenticodeVerifier { get; }
    public FakeProcessRunner ProcessRunner { get; }
    public WindowsDpapiCredentialStore CredentialStore { get; }
    public JsonLinesUpdateAuditLog AuditLog { get; }
    public ProtectedStagingManager StagingManager { get; }
    public UpdaterCredential DefaultCredential { get; }
    public bool PostgreSqlServiceRunning { get; set; } = true;
    public bool PostgreSqlTcpReachable { get; set; } = true;
    public string SimulatedSid { get; set; } = WindowsSystemIdentityGuard.SystemSid;

    public UpdaterTestHarness(
        string installedVersion = "2.0.0",
        string updaterVersion = "1.0.0",
        string channel = "stable",
        bool disableCloudSyncInEnv = false)
    {
        RootTempDir = Path.Combine(Path.GetTempPath(), $"HitzQMS-Updater-Tests-{Guid.NewGuid():N}");
        QmsProgramDataDir = Path.Combine(RootTempDir, "ProgramData", "HitzQMS");
        UpdaterRootDir = Path.Combine(QmsProgramDataDir, "updater");

        Directory.CreateDirectory(QmsProgramDataDir);
        Directory.CreateDirectory(Path.Combine(QmsProgramDataDir, "pgdata"));
        Directory.CreateDirectory(Path.Combine(QmsProgramDataDir, "vault"));

        // Seed existing QMS Universal data markers (database, outbox/delivery marker, DPAPI branch vault, credentials, .env).
        File.WriteAllText(Path.Combine(QmsProgramDataDir, "pgdata", "PG_VERSION"), "16");
        File.WriteAllText(Path.Combine(QmsProgramDataDir, "pgdata", "sync_outbox.marker"), "outbox_rows=42;head_office_sync_delivery=42");
        File.WriteAllBytes(Path.Combine(QmsProgramDataDir, "vault", "branch_installation.dpapi"), Encoding.UTF8.GetBytes("EXISTING-QMS-BRANCH-VAULT-CIPHERTEXT-DO-NOT-TOUCH"));
        File.WriteAllText(Path.Combine(QmsProgramDataDir, "credentials.json"), """{"host":"127.0.0.1","port":5435,"database":"hospital_qms","user":"qms_app","password":"local_test_password"}""");
        File.WriteAllText(Path.Combine(QmsProgramDataDir, "qms-runtime.json"), """{"role":"server","serverPort":5200,"databasePort":5435,"version":"2.0.0"}""");
        File.WriteAllText(
            Path.Combine(QmsProgramDataDir, ".env"),
            disableCloudSyncInEnv ? "QMS_DISABLE_CLOUD_SYNC=1\n" : "QMS_DISABLE_CLOUD_SYNC=0\n");

        SigningKeyPair = new TestEd25519KeyPair("release-key-2026-v1");
        Clock = new FakeClock();
        MockServerState = new MockUpdateServerState
        {
            LatestManifestKeyId = SigningKeyPair.KeyId
        };
        LocalBackendHandler = new MockLocalBackendHttpHandler();
        AuthenticodeVerifier = new ConfigurableAuthenticodeVerifier();
        ProcessRunner = new FakeProcessRunner();

        Options = new UpdaterOptions
        {
            ProductId = ReleaseManifest.UniversalProductId,
            UpdateChannel = channel,
            UpdaterVersion = updaterVersion,
            UpdaterRootDirectory = UpdaterRootDir,
            QmsProgramDataDirectory = QmsProgramDataDir,
            EnforceSystemIdentity = true,
            UseMockHttpServices = true,
            UpdateApiBaseUrl = "https://mock-updates.hitzqms.invalid",
            LocalBackendBaseUrl = "http://127.0.0.1:5200",
            InstalledVersionOverrideForTesting = installedVersion,
            HealthCheckTimeoutSeconds = 5,
            InstallerTimeoutSeconds = 30,
            PinnedEd25519PublicKeys = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                [SigningKeyPair.KeyId] = SigningKeyPair.PublicKeyBase64
            },
            MaintenanceWindow = new MaintenanceWindowOptions
            {
                StartHourLocal = 1,
                EndHourLocal = 5,
                FailClosedWhenQueueStatusUnknown = true
            }
        };

        var optsWrapper = Microsoft.Extensions.Options.Options.Create(Options);
        var identityGuard = new WindowsSystemIdentityGuard(() => SimulatedSid);
        CredentialStore = new WindowsDpapiCredentialStore(optsWrapper, identityGuard);
        AuditLog = new JsonLinesUpdateAuditLog(optsWrapper);
        StagingManager = new ProtectedStagingManager(optsWrapper, identityGuard);

        DefaultCredential = new UpdaterCredential
        {
            InstallationId = "inst-ibcc-lahore-test-001",
            UpdateToken = "upd_tok_dedicated_per_installation_9f8e7d6c5b4a3210",
            KeyScope = UpdaterCredential.RequiredScope
        };
        MockServerState.RequiredBearerToken = DefaultCredential.UpdateToken;
        CredentialStore.SaveCredentialAsync(DefaultCredential, CancellationToken.None).GetAwaiter().GetResult();
    }

    public byte[] SeedValidSignedRelease(
        string releaseVersion = "2.1.0",
        string channel = "stable",
        string minimumUpdaterVersion = "1.0.0",
        string packagePath = "releases/stable/2.1.0/HitzQMS-Setup-v2.1.0-x64.exe",
        string publisherSubject = "CN=IBCC HitzQMS Release Signer, O=IBCC, C=PK",
        string? publisherThumbprintSha256 = null,
        UpdateClassification classification = UpdateClassification.Optional,
        string? sha512Override = null,
        long? sizeOverride = null,
        int? maxSupportedMigration = null)
    {
        var packageBytes = Encoding.UTF8.GetBytes($"FAKE-SIGNED-NSIS-INSTALLER-PAYLOAD-{releaseVersion}-{Guid.NewGuid():N}");
        var (rawManifest, sig, _) = TestEd25519KeyPair.CreateSignedManifest(
            SigningKeyPair,
            packageBytes,
            Clock.UtcNow.AddMinutes(-5),
            releaseVersion,
            channel,
            minimumUpdaterVersion,
            packagePath,
            publisherSubject,
            publisherThumbprintSha256,
            classification,
            sha512Override,
            sizeOverride,
            maxSupportedMigration);

        MockServerState.LatestManifestRawBytes = rawManifest;
        MockServerState.LatestManifestSignatureBytes = sig;
        MockServerState.LatestManifestKeyId = SigningKeyPair.KeyId;
        MockServerState.ArtifactBytes = packageBytes;
        return packageBytes;
    }

    public UpdateOrchestrator BuildOrchestrator()
    {
        var optsWrapper = Microsoft.Extensions.Options.Options.Create(Options);
        var controlPlaneClient = new HttpClient(new MockUpdateHttpMessageHandler(MockServerState));
        var localBackendClient = new HttpClient(LocalBackendHandler);
        var identityGuard = new WindowsSystemIdentityGuard(() => SimulatedSid);

        return new UpdateOrchestrator(
            optsWrapper,
            new InstalledVersionProvider(optsWrapper),
            new WindowsDpapiCredentialStore(optsWrapper, identityGuard),
            new HttpUpdateManifestClient(controlPlaneClient, optsWrapper),
            new Ed25519ManifestVerifier(optsWrapper, Clock),
            new HttpInstallationAuthorizationClient(controlPlaneClient, optsWrapper),
            new HttpSignedDownloadUrlClient(controlPlaneClient, optsWrapper),
            new ProtectedStagingManager(optsWrapper, identityGuard),
            new HttpPackageDownloader(controlPlaneClient, optsWrapper),
            new Sha512PackageValidator(AuthenticodeVerifier, optsWrapper),
            new QmsMaintenanceWindowDetector(localBackendClient, optsWrapper, Clock),
            new SafetyInvariantsGuard(optsWrapper, Clock, _ => PostgreSqlServiceRunning),
            new SafeBackupOrchestrator(optsWrapper, Clock),
            new SafeInstallerExecutor(ProcessRunner, optsWrapper),
            new QmsHealthVerifier(
                localBackendClient,
                optsWrapper,
                Clock,
                _ => PostgreSqlServiceRunning,
                (_, _, _) => Task.FromResult(PostgreSqlTcpReachable)),
            new HttpUpdateStatusReporter(controlPlaneClient, optsWrapper),
            AuditLog,
            Clock,
            NullLogger<UpdateOrchestrator>.Instance);
    }

    /// <summary>Same orchestrator, but fetching releases from GitHub Releases through <paramref name="gitHubHandler"/>.</summary>
    public UpdateOrchestrator BuildGitHubOrchestrator(HttpMessageHandler gitHubHandler)
    {
        Options.UpdateSource = UpdateSources.GitHubReleases;
        Options.GitHubRepository = "hitsolutions-soft/qms-universal";
        Options.GitHubApiBaseUrl = "https://api.github.com";
        var optsWrapper = Microsoft.Extensions.Options.Options.Create(Options);
        var gitHubClient = new HttpClient(gitHubHandler);
        var localBackendClient = new HttpClient(LocalBackendHandler);
        var identityGuard = new WindowsSystemIdentityGuard(() => SimulatedSid);
        var state = new GitHubReleaseState();

        return new UpdateOrchestrator(
            optsWrapper,
            new InstalledVersionProvider(optsWrapper),
            new SelfProvisioningCredentialStore(new WindowsDpapiCredentialStore(optsWrapper, identityGuard)),
            new GitHubReleasesManifestClient(gitHubClient, optsWrapper, state),
            new Ed25519ManifestVerifier(optsWrapper, Clock),
            new GitHubReleasesAuthorizationClient(),
            new GitHubReleasesDownloadUrlClient(gitHubClient, optsWrapper, state),
            new ProtectedStagingManager(optsWrapper, identityGuard),
            new HttpPackageDownloader(gitHubClient, optsWrapper),
            new Sha512PackageValidator(AuthenticodeVerifier, optsWrapper),
            new QmsMaintenanceWindowDetector(localBackendClient, optsWrapper, Clock),
            new SafetyInvariantsGuard(optsWrapper, Clock, _ => PostgreSqlServiceRunning),
            new SafeBackupOrchestrator(optsWrapper, Clock),
            new SafeInstallerExecutor(ProcessRunner, optsWrapper),
            new QmsHealthVerifier(
                localBackendClient,
                optsWrapper,
                Clock,
                _ => PostgreSqlServiceRunning,
                (_, _, _) => Task.FromResult(PostgreSqlTcpReachable)),
            new LocalOnlyUpdateStatusReporter(),
            AuditLog,
            Clock,
            NullLogger<UpdateOrchestrator>.Instance);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(RootTempDir))
            {
                Directory.Delete(RootTempDir, recursive: true);
            }
        }
        catch
        {
            // Ignore temp cleanup races on Windows.
        }
    }
}
