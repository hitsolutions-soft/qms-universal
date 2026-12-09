using HitzQMS.Updater.Core;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.Core.Services;
using HitzQMS.Updater.Service;
using HitzQMS.Updater.Tests.Helpers;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class PollingAndWorkerTests
{
    [Fact]
    public void PollingJitterCalculator_Produces_Varied_Delays_Within_Expected_Bounds()
    {
        var baseInterval = TimeSpan.FromMinutes(60);
        const double jitterRatio = 0.20;
        var minExpected = TimeSpan.FromMinutes(48);
        var maxExpected = TimeSpan.FromMinutes(72);

        var samples = Enumerable.Range(0, 50)
            .Select(_ => PollingJitterCalculator.ComputeDelayWithJitter(baseInterval, jitterRatio))
            .ToList();

        Assert.All(samples, s =>
        {
            Assert.True(s >= minExpected, $"Delay {s} was below minimum {minExpected}.");
            Assert.True(s <= maxExpected, $"Delay {s} exceeded maximum {maxExpected}.");
        });

        Assert.True(samples.Distinct().Count() > 10, "Cryptographic jitter should produce varied polling intervals.");
    }

    [Fact]
    public async Task UpdaterBackgroundWorker_Executes_Periodic_Cycle_And_Shuts_Down_Cleanly()
    {
        using var harness = new UpdaterTestHarness(installedVersion: "2.0.0");
        harness.Options.InitialStartupDelaySeconds = 1;
        harness.Options.PollingIntervalMinutes = 1;
        harness.SeedValidSignedRelease(releaseVersion: "2.1.0");

        var orchestrator = harness.BuildOrchestrator();
        var identityGuard = new WindowsSystemIdentityGuard(() => WindowsSystemIdentityGuard.SystemSid);

        // Signal deterministically once the worker finishes its first cycle and schedules its next polling delay.
        var cycleFinishedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var signallingClock = new SignallingClock(cycleFinishedTcs, signalOnDelayNumber: 2);
        var worker = new UpdaterBackgroundWorker(
            orchestrator,
            identityGuard,
            Microsoft.Extensions.Options.Options.Create(harness.Options),
            signallingClock,
            NullLogger<UpdaterBackgroundWorker>.Instance);

        await worker.StartAsync(CancellationToken.None);
        var completed = await Task.WhenAny(cycleFinishedTcs.Task, Task.Delay(TimeSpan.FromSeconds(10)));
        Assert.Same(cycleFinishedTcs.Task, completed);
        await worker.StopAsync(CancellationToken.None);

        var attempts = await harness.AuditLog.ReadAllAsync(CancellationToken.None);
        Assert.NotEmpty(attempts);
        Assert.Equal(UpdateOutcome.InstalledAndVerified, attempts[0].Outcome);
    }

    [Fact]
    public void ServiceCollection_Wires_All_Required_Updater_Interfaces()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddHitzQmsUpdaterCore(opts =>
        {
            opts.UseMockHttpServices = true;
            opts.EnforceSystemIdentity = false;
        });

        using var provider = services.BuildServiceProvider();
        Assert.NotNull(provider.GetRequiredService<UpdateOrchestrator>());
        Assert.Equal("HitzQMS-Updater", UpdaterOptions.WindowsServiceName);
    }

    private sealed class SignallingClock : Core.Contracts.IClock
    {
        private readonly TaskCompletionSource _tcs;
        private readonly int _signalOnDelayNumber;
        private int _delayCount;

        public SignallingClock(TaskCompletionSource tcs, int signalOnDelayNumber)
        {
            _tcs = tcs;
            _signalOnDelayNumber = signalOnDelayNumber;
        }

        public DateTimeOffset UtcNow => new(2026, 12, 9, 2, 30, 0, TimeSpan.Zero);
        public DateTimeOffset LocalNow => new(2026, 12, 9, 2, 30, 0, TimeSpan.FromHours(5));

        public Task DelayAsync(TimeSpan delay, CancellationToken cancellationToken)
        {
            var count = Interlocked.Increment(ref _delayCount);
            if (count >= _signalOnDelayNumber)
            {
                _tcs.TrySetResult();
                return Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            }

            return Task.CompletedTask;
        }
    }
}
