$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\installer\postgresql\lahore-port.ps1')

$failed = 0
function Assert-Equal($name, $actual, $expected) {
    if ($actual -ne $expected) {
        Write-Host "FAIL: $name actual=$actual expected=$expected"
        $script:failed++
    } else {
        Write-Host "PASS: $name"
    }
}
function Assert-Throws($name, $script) {
    $threw = $false
    try { & $script } catch { $threw = $true }
    if (-not $threw) {
        Write-Host "FAIL: $name did not throw"
        $script:failed++
    } else {
        Write-Host "PASS: $name"
    }
}

$fresh = {
    param($port)
    if ($port -eq 5435) { return @{ State = 'Foreign'; Detail = '.lahore-dev' } }
    if ($port -eq 5436) { return @{ State = 'Free'; Detail = '' } }
    return @{ State = 'Foreign'; Detail = 'busy' }
}
$selected = Resolve-LahoreDatabasePort -PreferredPort 5435 -HasCluster $false -GetState $fresh
Assert-Equal 'fresh install skips a foreign 5435 and uses 5436' $selected 5436

$open = {
    param($port)
    if ($port -eq 5435) { return @{ State = 'Free'; Detail = '' } }
    return @{ State = 'Foreign'; Detail = 'busy' }
}
$selected = Resolve-LahoreDatabasePort -PreferredPort 5435 -HasCluster $false -GetState $open
Assert-Equal 'fresh install keeps a free 5435' $selected 5435

$ours = {
    param($port)
    if ($port -eq 5437) { return @{ State = 'Ours'; Detail = 'pgdata' } }
    return @{ State = 'Foreign'; Detail = 'busy' }
}
$selected = Resolve-LahoreDatabasePort -PreferredPort 5435 -SavedPort 5437 -HasCluster $true -GetState $ours
Assert-Equal 'existing cluster keeps saved port 5437' $selected 5437

Assert-Throws 'existing cluster does not attach to a foreign saved port' {
    Resolve-LahoreDatabasePort -PreferredPort 5435 -SavedPort 5435 -HasCluster $true -GetState $fresh
}

$allBusy = {
    param($port)
    return @{ State = 'Foreign'; Detail = "pid-$port" }
}
Assert-Throws 'fresh install fails when every Lahore port is foreign' {
    Resolve-LahoreDatabasePort -PreferredPort 5435 -HasCluster $false -GetState $allBusy
}

if ($failed -gt 0) { exit 1 }
Write-Host 'Lahore port selection tests passed'
