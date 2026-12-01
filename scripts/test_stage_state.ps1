# Verification script for Item 2: Stage State Visibility
$ErrorActionPreference = "Stop"

function Invoke-ScriptStage {
    param(
        [string]$StageName,
        [int]$StageCode,
        [scriptblock]$Action
    )
    $script:CurrentStageName = $StageName
    $script:CurrentStageCode = $StageCode
    try {
        . $Action
    } catch {
        throw "Failed at ${StageName}: $_"
    }
}

# Pre-declare variables in script scope (as in install-pg.ps1)
$script:DataDir = "C:\ProgramData\HospitalQMS\pgdata"
$script:SelectedPort = $null
$script:appPassword = $null
$script:realVersion = $null
$script:BackendUser = $null

Write-Host "--- Test 1: Simulating stages with script scoping ---"

Invoke-ScriptStage -StageName "Stage 1: Preflight" -StageCode 11 -Action {
    $script:realVersion = "1.0.6"
    $script:BackendUser = "DESKTOP-QR9CUAT\bader"
}

Invoke-ScriptStage -StageName "Stage 3: Port Selection" -StageCode 13 -Action {
    $script:SelectedPort = 5433
}

Invoke-ScriptStage -StageName "Stage 4: Credentials" -StageCode 14 -Action {
    $script:appPassword = "TestSecretPassword123"
}

# Verification stage: Later stage checks all variables set earlier
Invoke-ScriptStage -StageName "Stage 9: Verification in Later Stage" -StageCode 19 -Action {
    Write-Host "In Stage 9 reading earlier stage variables:"
    Write-Host "  DataDir:      $DataDir"
    Write-Host "  realVersion:  $realVersion"
    Write-Host "  BackendUser:  $BackendUser"
    Write-Host "  SelectedPort: $SelectedPort"
    Write-Host "  appPassword:  $appPassword"

    if ($DataDir -ne "C:\ProgramData\HospitalQMS\pgdata") { throw "DataDir mismatch" }
    if ($realVersion -ne "1.0.6") { throw "realVersion mismatch" }
    if ($BackendUser -ne "DESKTOP-QR9CUAT\bader") { throw "BackendUser mismatch" }
    if ($SelectedPort -ne 5433) { throw "SelectedPort mismatch" }
    if ($appPassword -ne "TestSecretPassword123") { throw "appPassword mismatch" }
}

Write-Host "`n✅ VERIFIED: All variables set in earlier stages are 100% visible and retained in later stages!"

Write-Host "`n--- Test 2: Demonstration of what happens WITHOUT `$script: scope ---"
function Invoke-TestWithoutScope {
    param([scriptblock]$Action)
    . $Action
}

Invoke-TestWithoutScope {
    $withoutScopeVar = "invisible_later"
    $script:withScopeVar = "visible_later"
}

Write-Host "  withoutScopeVar visible outside? '$withoutScopeVar' (Empty, destroyed upon function exit)"
Write-Host "  withScopeVar visible outside?    '$withScopeVar' (Preserved in script scope)"
