using System.Text;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Core.Models;
using HitzQMS.Updater.Core.Security;
using HitzQMS.Updater.Tests.Helpers;
using Xunit;

namespace HitzQMS.Updater.Tests;

public sealed class CredentialAndDpapiTests
{
    [Fact]
    public async Task Stores_And_Loads_Dedicated_Updater_Credential_Using_Windows_DPAPI_CurrentUser()
    {
        using var harness = new UpdaterTestHarness();
        var loaded = await harness.CredentialStore.LoadCredentialAsync(CancellationToken.None);

        Assert.NotNull(loaded);
        Assert.Equal(harness.DefaultCredential.InstallationId, loaded!.InstallationId);
        Assert.Equal(harness.DefaultCredential.UpdateToken, loaded.UpdateToken);
        Assert.Equal(UpdaterCredential.RequiredScope, loaded.KeyScope);

        // Verify on-disk ciphertext does NOT contain plaintext token.
        var rawCiphertext = await File.ReadAllBytesAsync(harness.Options.CredentialVaultFilePath);
        var rawAsText = Encoding.UTF8.GetString(rawCiphertext);
        Assert.DoesNotContain(harness.DefaultCredential.UpdateToken, rawAsText, StringComparison.Ordinal);
        Assert.DoesNotContain(harness.DefaultCredential.InstallationId, rawAsText, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Rejects_Credential_Access_When_Not_Running_As_NT_AUTHORITY_SYSTEM()
    {
        using var harness = new UpdaterTestHarness();
        harness.SimulatedSid = "S-1-5-21-1234567890-123456789-123456789-1001"; // Standard user SID

        await Assert.ThrowsAsync<UnauthorizedAccessException>(
            () => harness.CredentialStore.LoadCredentialAsync(CancellationToken.None));
    }

    [Fact]
    public async Task Rejects_Supabase_Service_Role_Jwt_Reuse_In_Updater_Credential_Store()
    {
        using var harness = new UpdaterTestHarness();
        var header = Convert.ToBase64String(Encoding.UTF8.GetBytes("""{"alg":"HS256","typ":"JWT"}""")).TrimEnd('=');
        var payload = Convert.ToBase64String(Encoding.UTF8.GetBytes("""{"iss":"supabase","role":"service_role","exp":9999999999}""")).TrimEnd('=');
        var fakeServiceRoleJwt = $"{header}.{payload}.signature_placeholder_123456";

        var badCred = new UpdaterCredential
        {
            InstallationId = "inst-001",
            UpdateToken = fakeServiceRoleJwt,
            KeyScope = UpdaterCredential.RequiredScope
        };

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => harness.CredentialStore.SaveCredentialAsync(badCred, CancellationToken.None));
        Assert.Contains("UPDATER_FORBIDDEN_SERVICE_ROLE_KEY", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Rejects_Branch_Ingestion_Key_Reuse_In_Updater_Credential_Store()
    {
        using var harness = new UpdaterTestHarness();
        var badCred = new UpdaterCredential
        {
            InstallationId = "inst-001",
            UpdateToken = "branch_ingest_live_secret_token_do_not_reuse_12345",
            KeyScope = UpdaterCredential.RequiredScope
        };

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => harness.CredentialStore.SaveCredentialAsync(badCred, CancellationToken.None));
        Assert.Contains("UPDATER_FORBIDDEN_CREDENTIAL_REUSE", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Rejects_Wrong_Credential_Scope()
    {
        using var harness = new UpdaterTestHarness();
        var badCred = new UpdaterCredential
        {
            InstallationId = "inst-001",
            UpdateToken = "upd_tok_valid_length_token_9876543210abcdef",
            KeyScope = "branch_sync_ingest"
        };

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => harness.CredentialStore.SaveCredentialAsync(badCred, CancellationToken.None));
        Assert.Contains("UPDATER_CREDENTIAL_SCOPE_INVALID", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Updater_Vault_Path_Is_Strictly_Isolated_From_Qms_Branch_DPAPI_Vault()
    {
        var opts = new UpdaterOptions();
        Assert.Equal(@"C:\ProgramData\HitzQMS\updater\vault\updater_credential.dpapi", opts.CredentialVaultFilePath);
        Assert.Equal(@"C:\ProgramData\HitzQMS\vault\branch_installation.dpapi", opts.QmsBranchVaultFilePath);
        Assert.NotEqual(opts.CredentialVaultFilePath, opts.QmsBranchVaultFilePath, StringComparer.OrdinalIgnoreCase);
    }
}
