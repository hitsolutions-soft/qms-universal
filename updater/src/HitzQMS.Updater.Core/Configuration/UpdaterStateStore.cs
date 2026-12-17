using System.Text.Json;
using HitzQMS.Updater.Core.Models;

namespace HitzQMS.Updater.Core.Configuration;

public sealed record PersistedUpdaterState
{
    public DateTimeOffset? LastCheckUtc { get; init; }
    public string? LastInstalledVersion { get; init; }
    public string? LastAttemptedVersion { get; init; }
    public UpdateOutcome? LastOutcome { get; init; }
    public string? LastErrorCode { get; init; }
    public string? LastVerifiedBackupDirectory { get; init; }
    public string? LastRetainedPreviousInstallerPath { get; init; }
    public bool RecoveryPending { get; init; }
    public string? RecoveryGuidance { get; init; }
    public int ConsecutiveFailures { get; init; }
}

public sealed class UpdaterStateStore
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true
    };

    private readonly string _stateFilePath;

    public UpdaterStateStore(string stateFilePath)
    {
        _stateFilePath = stateFilePath;
    }

    public async Task<PersistedUpdaterState> LoadAsync(CancellationToken cancellationToken)
    {
        if (!File.Exists(_stateFilePath))
        {
            return new PersistedUpdaterState();
        }

        try
        {
            var json = await File.ReadAllTextAsync(_stateFilePath, cancellationToken).ConfigureAwait(false);
            return JsonSerializer.Deserialize<PersistedUpdaterState>(json, JsonOptions) ?? new PersistedUpdaterState();
        }
        catch
        {
            return new PersistedUpdaterState();
        }
    }

    public async Task SaveAsync(PersistedUpdaterState state, CancellationToken cancellationToken)
    {
        var dir = Path.GetDirectoryName(_stateFilePath);
        if (!string.IsNullOrWhiteSpace(dir))
        {
            Directory.CreateDirectory(dir);
        }

        var tempPath = $"{_stateFilePath}.{Guid.NewGuid():N}.tmp";
        var json = JsonSerializer.Serialize(state, JsonOptions);
        await File.WriteAllTextAsync(tempPath, json, cancellationToken).ConfigureAwait(false);
        File.Move(tempPath, _stateFilePath, overwrite: true);
    }
}
