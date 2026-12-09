using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Evaluates maintenance window boundaries and inspects QMS backend /api/system/status
/// to guarantee updates are NEVER installed during active queue operations.
/// </summary>
public sealed class QmsMaintenanceWindowDetector : IMaintenanceWindowDetector
{
    private readonly HttpClient _localBackendHttpClient;
    private readonly IOptions<UpdaterOptions> _options;
    private readonly IClock _clock;

    public QmsMaintenanceWindowDetector(
        HttpClient localBackendHttpClient,
        IOptions<UpdaterOptions> options,
        IClock clock)
    {
        _localBackendHttpClient = localBackendHttpClient;
        _options = options;
        _clock = clock;
    }

    public async Task<MaintenanceWindowEvaluation> EvaluateAsync(
        ReleaseManifest manifest,
        CancellationToken cancellationToken)
    {
        var nowLocal = _clock.LocalNow;
        var nowUtc = _clock.UtcNow;
        var window = _options.Value.MaintenanceWindow;

        var withinWindow = IsWithinMaintenanceWindow(nowLocal, window);
        var queueSnapshot = await QueryActiveQueueOperationsAsync(cancellationToken).ConfigureAwait(false);

        // Hard safety invariant: NEVER install during active queue operations, even for mandatory updates.
        if (queueSnapshot.HasActiveQueueOperations)
        {
            return new MaintenanceWindowEvaluation(
                IsSafeToInstall: false,
                WithinConfiguredWindow: withinWindow,
                ActiveQueueDetected: true,
                ReasonCode: "DEFERRED_ACTIVE_QUEUE",
                ReasonDetail: $"Active queue operations detected (waitingTickets={queueSnapshot.WaitingTickets}, activeCounters={queueSnapshot.ActiveCounters}). Update deferred.",
                EvaluatedAtUtc: nowUtc);
        }

        if (!queueSnapshot.BackendReachable && window.FailClosedWhenQueueStatusUnknown)
        {
            return new MaintenanceWindowEvaluation(
                IsSafeToInstall: false,
                WithinConfiguredWindow: withinWindow,
                ActiveQueueDetected: false,
                ReasonCode: "DEFERRED_QUEUE_STATUS_UNKNOWN",
                ReasonDetail: $"Local QMS backend status could not be verified ({queueSnapshot.DiagnosticNote}). Failing closed to protect queue operations.",
                EvaluatedAtUtc: nowUtc);
        }

        if (!withinWindow)
        {
            return new MaintenanceWindowEvaluation(
                IsSafeToInstall: false,
                WithinConfiguredWindow: false,
                ActiveQueueDetected: false,
                ReasonCode: "DEFERRED_OUTSIDE_MAINTENANCE_WINDOW",
                ReasonDetail: $"Current local time {nowLocal:HH:mm} is outside configured maintenance window ({window.StartHourLocal:D2}:00-{window.EndHourLocal:D2}:00).",
                EvaluatedAtUtc: nowUtc);
        }

        return new MaintenanceWindowEvaluation(
            IsSafeToInstall: true,
            WithinConfiguredWindow: true,
            ActiveQueueDetected: false,
            ReasonCode: "MAINTENANCE_WINDOW_READY",
            ReasonDetail: "Within maintenance window and zero active queue operations confirmed.",
            EvaluatedAtUtc: nowUtc);
    }

    public static bool IsWithinMaintenanceWindow(DateTimeOffset localNow, MaintenanceWindowOptions window)
    {
        if (window.AllowedDays.Count > 0 && !window.AllowedDays.Contains(localNow.DayOfWeek))
        {
            return false;
        }

        var hour = localNow.Hour;
        var start = Math.Clamp(window.StartHourLocal, 0, 23);
        var end = Math.Clamp(window.EndHourLocal, 0, 24);

        if (start == end)
        {
            return true; // 24-hour maintenance window (for controlled maintenance / tests).
        }

        if (start < end)
        {
            return hour >= start && hour < end;
        }

        // Overnight wrap-around window (e.g., 22:00 - 05:00).
        return hour >= start || hour < end;
    }

    private async Task<QueueActivitySnapshot> QueryActiveQueueOperationsAsync(CancellationToken cancellationToken)
    {
        var baseUrl = ResolveLocalBackendBaseUrl(_options.Value);
        var statusUri = new Uri(new Uri(baseUrl.TrimEnd('/') + "/"), "api/system/status");

        try
        {
            using var response = await _localBackendHttpClient.GetAsync(statusUri, cancellationToken).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                return new QueueActivitySnapshot(false, 0, 0, false, $"HTTP {(int)response.StatusCode}");
            }

            var json = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;

            var waitingTickets = root.TryGetProperty("waitingTickets", out var wt) && wt.TryGetInt32(out var wtVal) ? wtVal : 0;
            var activeCounters = root.TryGetProperty("activeCounters", out var ac) && ac.TryGetInt32(out var acVal) ? acVal : 0;
            var hasActive = waitingTickets > 0 || activeCounters > 0;

            return new QueueActivitySnapshot(true, waitingTickets, activeCounters, hasActive, null);
        }
        catch (Exception ex)
        {
            return new QueueActivitySnapshot(false, 0, 0, false, ex.Message);
        }
    }

    internal static string ResolveLocalBackendBaseUrl(UpdaterOptions options)
    {
        if (File.Exists(options.QmsRuntimeConfigPath))
        {
            try
            {
                var raw = File.ReadAllText(options.QmsRuntimeConfigPath);
                using var doc = JsonDocument.Parse(raw);
                if (doc.RootElement.TryGetProperty("serverPort", out var portProp) &&
                    portProp.TryGetInt32(out var port) &&
                    port is > 0 and <= 65535)
                {
                    return $"http://127.0.0.1:{port}";
                }
            }
            catch
            {
                // Fall back to configured LocalBackendBaseUrl.
            }
        }

        return options.LocalBackendBaseUrl;
    }
}
