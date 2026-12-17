# Universal QMS database port selection. Dot-source only. Does not start PostgreSQL.
# Fresh installs may move within 5435-5445 when the preferred port belongs to
# another cluster. An existing HitzQMS cluster keeps its saved port.

function Resolve-QmsDatabasePortSelection {
    param(
        [int]$PreferredPort = 5435,
        [int]$SavedPort = 0,
        [bool]$HasCluster = $false,
        [Parameter(Mandatory = $true)][scriptblock]$GetState,
        [int]$RangeStart = 5435,
        [int]$RangeEnd = 5445,
        [string]$LogPath = 'C:\ProgramData\HitzQMS\pg-install.log'
    )

    if ($HasCluster) {
        $port = 0
        if ($SavedPort -gt 0) { $port = $SavedPort }
        elseif ($PreferredPort -ge $RangeStart -and $PreferredPort -le $RangeEnd) { $port = $PreferredPort }
        if ($port -lt 1) {
            throw "Existing HitzQMS database has no saved port in credentials.json, qms-runtime.json, or postgresql.conf. The data directory was not modified and no new password was generated."
        }
        $state = & $GetState $port
        $kind = if ($state -and $state.State) { [string]$state.State } else { 'Foreign' }
        $detail = if ($state -and $state.Detail) { [string]$state.Detail } else { 'another process' }
        if ($kind -eq 'Foreign') {
            throw "FATAL PORT CONFLICT: HitzQMS database port $port is occupied by another PostgreSQL ($detail). The existing data directory was not modified and Setup did not connect to that server. Free port $port, then run Repair. Log: $LogPath"
        }
        return $port
    }

    $candidates = New-Object System.Collections.Generic.List[int]
    if ($PreferredPort -ge $RangeStart -and $PreferredPort -le $RangeEnd) {
        $candidates.Add($PreferredPort)
    }
    for ($p = $RangeStart; $p -le $RangeEnd; $p++) {
        if (-not $candidates.Contains($p)) { $candidates.Add($p) }
    }

    $occupied = @()
    foreach ($p in $candidates) {
        $state = & $GetState $p
        $kind = if ($state -and $state.State) { [string]$state.State } else { 'Foreign' }
        $detail = if ($state -and $state.Detail) { [string]$state.Detail } else { 'occupied' }
        if ($kind -eq 'Free' -or $kind -eq 'Ours') { return $p }
        $occupied += "${p} ($detail)"
    }

    throw "No available HitzQMS database port in ${RangeStart}-${RangeEnd}. Occupied: $($occupied -join '; '). Setup did not attach to another installation's database. Free a port in that range and run Setup again. Log: C:\ProgramData\HitzQMS\InstallerLogs and $LogPath"
}

function Resolve-LahoreDatabasePort {
    param(
        [int]$PreferredPort = 5435,
        [int]$SavedPort = 0,
        [bool]$HasCluster = $false,
        [Parameter(Mandatory = $true)][scriptblock]$GetState,
        [int]$RangeStart = 5435,
        [int]$RangeEnd = 5445
    )
    return Resolve-QmsDatabasePortSelection -PreferredPort $PreferredPort -SavedPort $SavedPort -HasCluster $HasCluster -GetState $GetState -RangeStart $RangeStart -RangeEnd $RangeEnd
}
