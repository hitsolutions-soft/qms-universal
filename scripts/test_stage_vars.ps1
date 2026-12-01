# Test variable visibility across Invoke-ScriptStage stages
$content = Get-Content 'installer\postgresql\install-pg.ps1' -Raw

$scriptMatches = [regex]::Matches($content, '\$script:([a-zA-Z0-9_]+)')
$scriptVars = @($scriptMatches | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)

Write-Host "Variables explicitly using `$script: scope:"
$scriptVars | ForEach-Object { Write-Host "  - $_" }
