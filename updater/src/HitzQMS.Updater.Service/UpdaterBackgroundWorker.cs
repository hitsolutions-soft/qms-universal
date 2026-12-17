using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Services;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Service;

/// <summary>
/// Long-running Windows Service worker ("HitzQMS-Updater") that runs independently of the QMS backend,
/// checks for updates periodically with cryptographic jitter, and enforces all update safety invariants.
/// </summary>
public sealed class UpdaterBackgroundWorker : BackgroundService
{
    private readonly UpdateOrchestrator _orchestrator;
    private readonly ISystemIdentityGuard _identityGuard;
    private readonly IOptions<UpdaterOptions> _options;
    private readonly IClock _clock;
    private readonly ILogger<UpdaterBackgroundWorker> _logger;

    public UpdaterBackgroundWorker(
        UpdateOrchestrator orchestrator,
        ISystemIdentityGuard identityGuard,
        IOptions<UpdaterOptions> options,
        IClock clock,
        ILogger<UpdaterBackgroundWorker> logger)
    {
        _orchestrator = orchestrator;
        _identityGuard = identityGuard;
        _options = options;
        _clock = clock;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var opts = _options.Value;
        var currentSid = _identityGuard.GetCurrentSecurityIdentifier();

        _logger.LogInformation(
            "Starting {ServiceName} v{UpdaterVersion} (ProductId={ProductId}, Channel={Channel}, CurrentSID={Sid}, MockHttp={MockMode}, Root={Root})",
            UpdaterOptions.WindowsServiceName,
            opts.UpdaterVersion,
            opts.ProductId,
            opts.UpdateChannel,
            currentSid,
            opts.UseMockHttpServices,
            opts.UpdaterRootDirectory);

        if (opts.EnforceSystemIdentity)
        {
            _identityGuard.EnsureSystemIdentityIfRequired(true, "StartUpdaterService");
        }

        var initialBase = TimeSpan.FromSeconds(Math.Max(0, opts.InitialStartupDelaySeconds));
        if (initialBase > TimeSpan.Zero)
        {
            var startupDelay = PollingJitterCalculator.ComputeDelayWithJitter(initialBase, opts.PollingJitterRatio);
            _logger.LogInformation("Initial update check scheduled in {DelaySeconds:F1}s.", startupDelay.TotalSeconds);
            await _clock.DelayAsync(startupDelay, stoppingToken).ConfigureAwait(false);
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var result = await _orchestrator.RunUpdateCycleAsync(stoppingToken).ConfigureAwait(false);
                _logger.LogInformation(
                    "Update cycle {AttemptId} finished: Outcome={Outcome}, Current={CurrentVersion}, Target={TargetVersion}, ErrorCode={ErrorCode}, RequiresRecovery={RequiresRecovery}",
                    result.AttemptId,
                    result.Outcome,
                    result.CurrentVersion,
                    result.TargetVersion,
                    result.ErrorCode,
                    result.RequiresRecovery);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Unhandled exception during update cycle; service remains active and will retry after polling interval.");
            }

            var baseInterval = TimeSpan.FromMinutes(Math.Max(1, opts.PollingIntervalMinutes));
            var nextDelay = PollingJitterCalculator.ComputeDelayWithJitter(baseInterval, opts.PollingJitterRatio);
            _logger.LogInformation("Next update check scheduled in {DelayMinutes:F2} minutes.", nextDelay.TotalMinutes);

            try
            {
                await _clock.DelayAsync(nextDelay, stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
        }

        _logger.LogInformation("{ServiceName} stopped cleanly.", UpdaterOptions.WindowsServiceName);
    }
}
