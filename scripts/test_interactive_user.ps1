$csUser = (Get-CimInstance Win32_ComputerSystem).UserName
Write-Host "1. Win32_ComputerSystem UserName: $csUser"

$explorerProc = Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe'" | Select-Object -First 1
if ($explorerProc) {
    $owner = Invoke-CimMethod -InputObject $explorerProc -MethodName GetOwner
    Write-Host "2. explorer.exe process owner: $($owner.Domain)\$($owner.User)"
}

Write-Host "3. Current identity: $([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)"
Write-Host "4. USERNAME env: $env:USERNAME"
