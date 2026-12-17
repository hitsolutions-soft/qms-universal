using System.Net.Sockets;
using System.ServiceProcess;
using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Verifies QMS backend HTTP health (/api/health and /api/health/database) and local PostgreSQL health
/// after an update installation. Strictly read-only — never stops or mutates PostgreSQL.
/// </summary>
public sealed class QmsHealthVerifier : IHealthVerifier
{
    private readonly HttpClient _localBackendHttpClient;
    private readonly IOptions<UpdaterOptions> _options;
    private readonly IClock _clock;
    private readonly Func<string, bool>? _pgServiceStatusProbeOverride;
    private readonly Func<string, int, CancellationToken, Task<bool>>? _pgTcpProbeOverride;

    public QmsHealthVerifier(
        HttpClient localBackendHttpClient,
        IOptions<UpdaterOptions> options,
        IClock clock,
        Func<string, bool>? pgServiceStatusProbeOverride = null,
        Func<string, int, CancellationToken, Task<bool>>? pgTcpProbeOverride = null)
    {
        _localBackendHttpClient = localBackendHttpClient;
        _options = options;
        _clock = clock;
        _pgServiceStatusProbeOverride = pgServiceStatusProbeOverride;
        _pgTcpProbeOverride = pgTcpProbeOverride;
    }

    public async Task<HealthVerificationResult> VerifyPostInstallHealthAsync(
        string expectedVersion,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        var opts = _options.Value;
        var deadline = _clock.UtcNow + (timeout > TimeSpan.Zero ? timeout : TimeSpan.FromSeconds(1));
        var baseUrl = QmsMaintenanceWindowDetector.ResolveLocalBackendBaseUrl(opts);
        var dbPort = ResolveDatabasePort(opts);

        HealthVerificationResult lastResult = new(
            false,
            false,
            false,
            false,
            null,
            "HEALTH_TIMEOUT",
            "Post-install health verification did not complete before timeout.");

        while (true)
        {
            var pgServiceRunning = CheckPostgreSqlServiceRunning(opts.PostgreSqlServiceName);
            var pgTcpReachable = await CheckPostgreSqlTcpAsync(opts.PostgreSqlHost, dbPort, cancellationToken).ConfigureAwait(false);
            var (backendOk, dbReportedOk, reportedVersion, backendError, schemaIncompatible) =
                await CheckBackendHealthEndpointsAsync(baseUrl, cancellationToken).ConfigureAwait(false);

            if (schemaIncompatible)
            {
                return new HealthVerificationResult(
                    IsHealthy: false,
                    BackendHealthy: false,
                    PostgreSqlHealthy: pgTcpReachable,
                    PostgreSqlServiceRunning: pgServiceRunning,
                    ReportedBackendVersion: reportedVersion,
                    FailureCode: "SCHEMA_INCOMPATIBLE",
                    FailureReason: backendError ?? "Backend refused startup due to incompatible database schema.");
            }

            var pgHealthy = pgTcpReachable && dbReportedOk;
            if (backendOk && pgHealthy && pgServiceRunning)
            {
                return new HealthVerificationResult(
                    IsHealthy: true,
                    BackendHealthy: true,
                    PostgreSqlHealthy: true,
                    PostgreSqlServiceRunning: true,
                    ReportedBackendVersion: reportedVersion,
                    FailureCode: null,
                    FailureReason: null);
            }

            var reason = !pgServiceRunning
                ? $"PostgreSQL service '{opts.PostgreSqlServiceName}' is not running."
                : !pgTcpReachable
                    ? $"PostgreSQL TCP listener {opts.PostgreSqlHost}:{dbPort} is unreachable."
                    : !backendOk
                        ? $"QMS backend health endpoint unhealthy: {backendError}"
                        : "QMS backend reported PostgreSQL database disconnected.";

            lastResult = new HealthVerificationResult(
                IsHealthy: false,
                BackendHealthy: backendOk,
                PostgreSqlHealthy: pgHealthy,
                PostgreSqlServiceRunning: pgServiceRunning,
                ReportedBackendVersion: reportedVersion,
                FailureCode: !pgHealthy || !pgServiceRunning ? "POSTGRESQL_UNHEALTHY" : "BACKEND_UNHEALTHY",
                FailureReason: reason);

            if (_clock.UtcNow >= deadline)
            {
                return lastResult;
            }

            var remaining = deadline - _clock.UtcNow;
            var wait = remaining < TimeSpan.FromSeconds(2) ? remaining : TimeSpan.FromSeconds(2);
            if (wait > TimeSpan.Zero)
            {
                await _clock.DelayAsync(wait, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    private async Task<(bool BackendOk, bool DbConnected, string? Version, string? Error, bool SchemaIncompatible)> CheckBackendHealthEndpointsAsync(
        string baseUrl,
        CancellationToken cancellationToken)
    {
        try
        {
            var healthUri = new Uri(new Uri(baseUrl.TrimEnd('/') + "/"), "api/health");
            using var healthResp = await _localBackendHttpClient.GetAsync(healthUri, cancellationToken).ConfigureAwait(false);
            var body = await healthResp.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);

            if (!healthResp.IsSuccessStatusCode)
            {
                try
                {
                    using var errDoc = JsonDocument.Parse(body);
                    var errRoot = errDoc.RootElement;
                    var errStatus = errRoot.TryGetProperty("status", out var st) ? st.GetString() : null;
                    if (string.Equals(errStatus, "incompatible_schema", StringComparison.OrdinalIgnoreCase))
                    {
                        var errMsg = errRoot.TryGetProperty("message", out var msg) ? msg.GetString() : "Incompatible database schema";
                        var errVer = errRoot.TryGetProperty("version", out var v) ? v.GetString() : null;
                        return (false, false, errVer, errMsg, true);
                    }
                }
                catch
                {
                    // Fall through to HTTP status error.
                }
                return (false, false, null, $"GET /api/health returned HTTP {(int)healthResp.StatusCode}", false);
            }

            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;

            var serviceName = root.TryGetProperty("service", out var svc) ? svc.GetString() : null;
            var appName = root.TryGetProperty("app", out var app) ? app.GetString() : null;
            var isQms = string.Equals(serviceName, "HitzQMS", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(appName, "hospital-qms", StringComparison.OrdinalIgnoreCase);

            var version = root.TryGetProperty("version", out var ver) ? ver.GetString() : null;

            if (root.TryGetProperty("migrationsReady", out var mr) && mr.ValueKind == JsonValueKind.False)
            {
                return (false, false, version, "Backend migrations are not yet ready.", false);
            }

            var dbConnected = false;
            if (root.TryGetProperty("db", out var dbObj) &&
                dbObj.ValueKind == JsonValueKind.Object &&
                dbObj.TryGetProperty("connected", out var connProp) &&
                connProp.ValueKind == JsonValueKind.True)
            {
                dbConnected = true;
            }
            else if (root.TryGetProperty("databaseStatus", out var dbStatus) &&
                     string.Equals(dbStatus.GetString(), "CONNECTED", StringComparison.OrdinalIgnoreCase))
            {
                dbConnected = true;
            }

            if (!isQms)
            {
                return (false, dbConnected, version, "Health response did not identify HitzQMS service.", false);
            }

            // Cross-check /api/health/database when available.
            var dbHealthUri = new Uri(new Uri(baseUrl.TrimEnd('/') + "/"), "api/health/database");
            using var dbResp = await _localBackendHttpClient.GetAsync(dbHealthUri, cancellationToken).ConfigureAwait(false);
            if (dbResp.IsSuccessStatusCode)
            {
                var dbBody = await dbResp.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
                using var dbDoc = JsonDocument.Parse(dbBody);
                if (dbDoc.RootElement.TryGetProperty("connected", out var c) && c.ValueKind == JsonValueKind.False)
                {
                    dbConnected = false;
                }
            }

            return (true, dbConnected, version, null, false);
        }
        catch (Exception ex)
        {
            return (false, false, null, ex.Message, false);
        }
    }

    private bool CheckPostgreSqlServiceRunning(string serviceName)
    {
        if (_pgServiceStatusProbeOverride is not null)
        {
            return _pgServiceStatusProbeOverride(serviceName);
        }

        try
        {
            using var controller = new ServiceController(serviceName);
            return controller.Status == ServiceControllerStatus.Running;
        }
        catch
        {
            // Service may not be installed on a non-server workstation; TCP + backend DB check will still validate.
            return false;
        }
    }

    private async Task<bool> CheckPostgreSqlTcpAsync(string host, int port, CancellationToken cancellationToken)
    {
        if (_pgTcpProbeOverride is not null)
        {
            return await _pgTcpProbeOverride(host, port, cancellationToken).ConfigureAwait(false);
        }

        try
        {
            using var tcp = new TcpClient();
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            cts.CancelAfter(TimeSpan.FromSeconds(3));
            await tcp.ConnectAsync(host, port, cts.Token).ConfigureAwait(false);
            return tcp.Connected;
        }
        catch
        {
            return false;
        }
    }

    private static int ResolveDatabasePort(UpdaterOptions opts)
    {
        if (File.Exists(opts.QmsRuntimeConfigPath))
        {
            try
            {
                var raw = File.ReadAllText(opts.QmsRuntimeConfigPath);
                using var doc = JsonDocument.Parse(raw);
                if (doc.RootElement.TryGetProperty("databasePort", out var p) &&
                    p.TryGetInt32(out var port) &&
                    port is > 0 and <= 65535)
                {
                    return port;
                }
            }
            catch
            {
                // Use configured default.
            }
        }

        return opts.PostgreSqlPort;
    }
}
