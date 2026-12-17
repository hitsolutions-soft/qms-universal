using System.Security.Cryptography;
using HitzQMS.Updater.Core.Contracts;

namespace HitzQMS.Updater.Core.Services;

public sealed class SystemClock : IClock
{
    public DateTimeOffset UtcNow => DateTimeOffset.UtcNow;
    public DateTimeOffset LocalNow => DateTimeOffset.Now;
    public Task DelayAsync(TimeSpan delay, CancellationToken cancellationToken) => Task.Delay(delay, cancellationToken);
}

/// <summary>
/// Computes polling intervals with cryptographically random symmetric jitter to prevent synchronized update storms.
/// </summary>
public static class PollingJitterCalculator
{
    public static TimeSpan ComputeDelayWithJitter(TimeSpan baseInterval, double jitterRatio)
    {
        if (baseInterval <= TimeSpan.Zero)
        {
            return TimeSpan.FromSeconds(1);
        }

        var clampedRatio = Math.Clamp(jitterRatio, 0.0, 0.5);
        if (clampedRatio <= 0.0)
        {
            return baseInterval;
        }

        // Uniform random double in [-1.0, +1.0] using CSPRNG.
        Span<byte> bytes = stackalloc byte[8];
        RandomNumberGenerator.Fill(bytes);
        var raw = BitConverter.ToUInt64(bytes) / (double)ulong.MaxValue; // [0, 1]
        var signedUnit = (raw * 2.0) - 1.0; // [-1, +1]

        var factor = 1.0 + (signedUnit * clampedRatio);
        var milliseconds = Math.Max(1000.0, baseInterval.TotalMilliseconds * factor);
        return TimeSpan.FromMilliseconds(milliseconds);
    }
}
