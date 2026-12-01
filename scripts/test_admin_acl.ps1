# Test script for ADMIN branch of credentials.json ACL
$ErrorActionPreference = "Stop"

$testFile = [System.IO.Path]::GetTempFileName()
try {
    # Resolve interactive user
    $appUser = $null
    try {
        $explorerProc = Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe'" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($explorerProc) {
            $owner = Invoke-CimMethod -InputObject $explorerProc -MethodName GetOwner -ErrorAction SilentlyContinue
            if ($owner -and $owner.User) {
                $appUser = if ($owner.Domain) { "$($owner.Domain)\$($owner.User)" } else { $owner.User }
            }
        }
    } catch {}
    if (-not $appUser) {
        try {
            $appUser = (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName
        } catch {}
    }

    Write-Host "Resolved interactive app user: $appUser"
    Write-Host "Current process USERNAME: $env:USERNAME"

    # Simulate Admin Branch ACL on test file
    & icacls.exe "$testFile" /inheritance:r | Out-Null
    & icacls.exe "$testFile" /remove:g "BUILTIN\Users" "NT AUTHORITY\Authenticated Users" "Users" "Authenticated Users" "Everyone" | Out-Null
    & icacls.exe "$testFile" /grant:r "SYSTEM:(F)" "Administrators:(F)" | Out-Null

    $targetUsers = @($appUser, $env:USERNAME) | Where-Object { $_ -and $_ -notmatch '(?i)SYSTEM|Administrators' } | Select-Object -Unique
    foreach ($u in $targetUsers) {
        & icacls.exe "$testFile" /grant:r "${u}:(R)" | Out-Null
        Write-Host "Granted explicit read access to: $u"
    }

    Write-Host "`nicacls output on test credentials file:"
    & icacls.exe "$testFile"

    # Now also apply the Admin branch logic directly to the real credentials.json if accessible
    $realCreds = "C:\ProgramData\HospitalQMS\credentials.json"
    if (Test-Path $realCreds) {
        Write-Host "`nApplying Admin branch ACL to real credentials.json:"
        & icacls.exe "$realCreds" /inheritance:r | Out-Null
        & icacls.exe "$realCreds" /remove:g "BUILTIN\Users" "NT AUTHORITY\Authenticated Users" "Users" "Authenticated Users" "Everyone" | Out-Null
        & icacls.exe "$realCreds" /grant:r "SYSTEM:(F)" "Administrators:(F)" | Out-Null
        foreach ($u in $targetUsers) {
            & icacls.exe "$realCreds" /grant:r "${u}:(R)" | Out-Null
        }
        Write-Host "`nicacls output on real credentials.json:"
        & icacls.exe "$realCreds"
    }
} finally {
    Remove-Item $testFile -Force -ErrorAction SilentlyContinue
}
