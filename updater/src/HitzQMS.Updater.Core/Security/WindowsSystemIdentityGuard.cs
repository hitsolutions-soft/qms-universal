using System.Security.Principal;
using HitzQMS.Updater.Core.Contracts;

namespace HitzQMS.Updater.Core.Security;

public sealed class WindowsSystemIdentityGuard : ISystemIdentityGuard
{
    public const string SystemSid = "S-1-5-18";

    private readonly Func<string>? _sidProviderOverride;

    public WindowsSystemIdentityGuard()
    {
    }

    public WindowsSystemIdentityGuard(Func<string> sidProviderOverride)
    {
        _sidProviderOverride = sidProviderOverride;
    }

    public string GetCurrentSecurityIdentifier()
    {
        if (_sidProviderOverride is not null)
        {
            return _sidProviderOverride() ?? string.Empty;
        }

        using var identity = WindowsIdentity.GetCurrent();
        return identity.User?.Value ?? string.Empty;
    }

    public bool IsRunningAsSystem()
    {
        return string.Equals(GetCurrentSecurityIdentifier(), SystemSid, StringComparison.OrdinalIgnoreCase);
    }

    public void EnsureSystemIdentityIfRequired(bool enforceSystemIdentity, string operationName)
    {
        if (!enforceSystemIdentity)
        {
            return;
        }

        var currentSid = GetCurrentSecurityIdentifier();
        if (!string.Equals(currentSid, SystemSid, StringComparison.OrdinalIgnoreCase))
        {
            throw new UnauthorizedAccessException(
                $"UPDATER_SYSTEM_IDENTITY_REQUIRED: Operation '{operationName}' must execute under NT AUTHORITY\\SYSTEM ({SystemSid}). Current SID: '{currentSid}'.");
        }
    }
}
