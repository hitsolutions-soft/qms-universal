using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using HitzQMS.Updater.Core.Contracts;
using HitzQMS.Updater.Core.Models;

namespace HitzQMS.Updater.Core.Security;

/// <summary>
/// Verifies Windows Authenticode signatures using WinVerifyTrust and validates signer publisher identity
/// (X.509 Subject and optional pinned SHA-256 certificate thumbprint).
/// </summary>
public sealed class WindowsAuthenticodeVerifier : IAuthenticodeVerifier
{
    private static readonly Guid WinTrustActionGenericVerifyV2 = new("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

    private const uint WtdUiNone = 2;
    private const uint WtdRevokeWholeChain = 1;
    private const uint WtdChoiceFile = 1;
    private const uint WtdStateActionVerify = 0x00000001;
    private const uint WtdStateActionClose = 0x00000002;
    private const uint WtdSaferFlag = 0x00000100;

    public AuthenticodeVerificationResult VerifyFile(
        string filePath,
        AuthenticodePublisherIdentity expectedPublisher)
    {
        if (string.IsNullOrWhiteSpace(filePath) || !File.Exists(filePath))
        {
            return new AuthenticodeVerificationResult(
                false,
                null,
                null,
                "AUTHENTICODE_FILE_MISSING",
                "Target file does not exist for Authenticode verification.");
        }

        if (expectedPublisher is null || string.IsNullOrWhiteSpace(expectedPublisher.SubjectName))
        {
            return new AuthenticodeVerificationResult(
                false,
                null,
                null,
                "AUTHENTICODE_PUBLISHER_UNSPECIFIED",
                "Expected Authenticode publisher identity was not specified.");
        }

        var trustStatus = VerifyWinTrust(filePath);
        if (trustStatus != 0)
        {
            return new AuthenticodeVerificationResult(
                false,
                null,
                null,
                "AUTHENTICODE_UNTRUSTED",
                $"WinVerifyTrust failed with status 0x{trustStatus:X8}.");
        }

        X509Certificate2? signerCert = null;
        try
        {
#pragma warning disable SYSLIB0057 // Authenticode extraction via Win32 Authenticode signed file API on Windows
            using var baseCert = X509Certificate.CreateFromSignedFile(filePath);
            signerCert = new X509Certificate2(baseCert);
#pragma warning restore SYSLIB0057
        }
        catch (Exception ex)
        {
            return new AuthenticodeVerificationResult(
                false,
                null,
                null,
                "AUTHENTICODE_CERT_EXTRACT_FAILED",
                $"Failed to extract Authenticode signer certificate: {ex.Message}");
        }

        using (signerCert)
        {
            var actualSubject = signerCert.Subject ?? string.Empty;
            var actualThumbprintSha256 = signerCert.GetCertHashString(HashAlgorithmName.SHA256);

            if (!MatchesPublisherSubject(actualSubject, expectedPublisher.SubjectName))
            {
                return new AuthenticodeVerificationResult(
                    false,
                    actualSubject,
                    actualThumbprintSha256,
                    "AUTHENTICODE_PUBLISHER_MISMATCH",
                    $"Authenticode signer subject '{actualSubject}' does not match expected publisher '{expectedPublisher.SubjectName}'.");
            }

            if (!string.IsNullOrWhiteSpace(expectedPublisher.ThumbprintSha256) &&
                !string.Equals(actualThumbprintSha256, expectedPublisher.ThumbprintSha256.Trim(), StringComparison.OrdinalIgnoreCase))
            {
                return new AuthenticodeVerificationResult(
                    false,
                    actualSubject,
                    actualThumbprintSha256,
                    "AUTHENTICODE_THUMBPRINT_MISMATCH",
                    "Authenticode signer certificate SHA-256 thumbprint does not match manifest pin.");
            }

            return new AuthenticodeVerificationResult(
                true,
                actualSubject,
                actualThumbprintSha256,
                null,
                null);
        }
    }

    public static bool MatchesPublisherSubject(string actualSubject, string expectedSubject)
    {
        if (string.IsNullOrWhiteSpace(actualSubject) || string.IsNullOrWhiteSpace(expectedSubject))
        {
            return false;
        }

        var actualNorm = NormalizeDn(actualSubject);
        var expectedNorm = NormalizeDn(expectedSubject);
        return string.Equals(actualNorm, expectedNorm, StringComparison.OrdinalIgnoreCase);
    }

    private static string NormalizeDn(string dn)
    {
        var parts = dn.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return string.Join(", ", parts);
    }

    private static uint VerifyWinTrust(string filePath)
    {
        var fileInfo = new WinTrustFileInfo
        {
            cbStruct = (uint)Marshal.SizeOf<WinTrustFileInfo>(),
            pcwszFilePath = Marshal.StringToCoTaskMemUni(filePath),
            hFile = IntPtr.Zero,
            pgKnownSubject = IntPtr.Zero
        };

        var fileInfoPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf<WinTrustFileInfo>());
        try
        {
            Marshal.StructureToPtr(fileInfo, fileInfoPtr, false);

            var trustData = new WinTrustData
            {
                cbStruct = (uint)Marshal.SizeOf<WinTrustData>(),
                pPolicyCallbackData = IntPtr.Zero,
                pSIPClientData = IntPtr.Zero,
                dwUIChoice = WtdUiNone,
                fdwRevocationChecks = WtdRevokeWholeChain,
                dwUnionChoice = WtdChoiceFile,
                pFile = fileInfoPtr,
                dwStateAction = WtdStateActionVerify,
                hWVTStateData = IntPtr.Zero,
                pwszURLReference = IntPtr.Zero,
                dwProvFlags = WtdSaferFlag,
                dwUIContext = 0
            };

            var action = WinTrustActionGenericVerifyV2;
            var status = WinVerifyTrust(IntPtr.Zero, ref action, ref trustData);

            trustData.dwStateAction = WtdStateActionClose;
            _ = WinVerifyTrust(IntPtr.Zero, ref action, ref trustData);

            return status;
        }
        finally
        {
            Marshal.FreeCoTaskMem(fileInfoPtr);
            if (fileInfo.pcwszFilePath != IntPtr.Zero)
            {
                Marshal.FreeCoTaskMem(fileInfo.pcwszFilePath);
            }
        }
    }

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = false, CharSet = CharSet.Unicode)]
    private static extern uint WinVerifyTrust(
        IntPtr hwnd,
        ref Guid pgActionID,
        ref WinTrustData pWVTData);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WinTrustFileInfo
    {
        public uint cbStruct;
        public IntPtr pcwszFilePath;
        public IntPtr hFile;
        public IntPtr pgKnownSubject;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WinTrustData
    {
        public uint cbStruct;
        public IntPtr pPolicyCallbackData;
        public IntPtr pSIPClientData;
        public uint dwUIChoice;
        public uint fdwRevocationChecks;
        public uint dwUnionChoice;
        public IntPtr pFile;
        public uint dwStateAction;
        public IntPtr hWVTStateData;
        public IntPtr pwszURLReference;
        public uint dwProvFlags;
        public uint dwUIContext;
    }
}
