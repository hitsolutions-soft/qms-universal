using System.Text;
using System.Text.Json;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using Microsoft.Extensions.Options;

namespace HitzQMS.Updater.Core.Services;

/// <summary>
/// Persists every update attempt and result locally as append-only JSON Lines under C:\ProgramData\HitzQMS\updater\logs.
/// </summary>
public sealed class JsonLinesUpdateAuditLog : IUpdateAuditLog
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = false,
        PropertyNameCaseInsensitive = true
    };

    private readonly IOptions<UpdaterOptions> _options;
    private readonly SemaphoreSlim _writeLock = new(1, 1);

    public JsonLinesUpdateAuditLog(IOptions<UpdaterOptions> options)
    {
        _options = options;
    }

    public async Task AppendAsync(UpdateAttemptRecord record, CancellationToken cancellationToken)
    {
        var path = _options.Value.AuditLogFilePath;
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrWhiteSpace(dir))
        {
            Directory.CreateDirectory(dir);
            WindowsAclHardener.TryHardenDirectory(dir);
        }

        var line = JsonSerializer.Serialize(record, JsonOptions) + Environment.NewLine;

        await _writeLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await File.AppendAllTextAsync(path, line, Encoding.UTF8, cancellationToken).ConfigureAwait(false);
            WindowsAclHardener.TryHardenFile(path);
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public async Task<IReadOnlyList<UpdateAttemptRecord>> ReadAllAsync(CancellationToken cancellationToken)
    {
        var path = _options.Value.AuditLogFilePath;
        if (!File.Exists(path))
        {
            return [];
        }

        var lines = await File.ReadAllLinesAsync(path, Encoding.UTF8, cancellationToken).ConfigureAwait(false);
        var records = new List<UpdateAttemptRecord>(lines.Length);
        foreach (var line in lines)
        {
            if (string.IsNullOrWhiteSpace(line))
            {
                continue;
            }

            var parsed = JsonSerializer.Deserialize<UpdateAttemptRecord>(line, JsonOptions);
            if (parsed is not null)
            {
                records.Add(parsed);
            }
        }

        return records;
    }
}
