<#
.SYNOPSIS
    Creo session handling for PartFinder's indexer.

.DESCRIPTION
    PartFinder's indexing Creo cannot start its trail while ANOTHER Creo session is open on the same PC
    (reproduced: the second session opens to its home screen and never replays the trail). So before indexing:

      1. PartFinder's OWN leftover indexing sessions (started by an earlier run, often invisible on the hidden
         desktop) are closed automatically - they are recognised by the trail file in their command line
         (...\pf_trails\parts_1.txt or the older ...\creo_index_trails\parts_1.txt).
      2. Any OTHER Creo session (the user's own work, or one opened with "Open in Creo") is reported. It is
         only closed when the user has explicitly agreed (-CloseOtherCreo in Index-CreoParts.ps1).

    Run directly:   Creo-Sessions.ps1 -Action Preflight   -> closes (1), prints JSON describing (2).
    Dot-source:     . .\Creo-Sessions.ps1 -Action None     -> just loads the functions.
#>
param([ValidateSet('None', 'Preflight')][string]$Action = 'None')

$script:IndexerTrailPattern = '\\(pf_trails|creo_index_trails)\\(parts|asm|fix)_\d+\.txt'
$script:OpenTrailPattern    = '\\creo_open_trails\\open_([^\\]+)\.txt'

$script:helperTried = $false
function Initialize-WindowHelper {
    if ($script:helperTried) { return }
    $script:helperTried = $true
    try {
        $dll = Join-Path $PSScriptRoot 'PartFinderHelper.dll'
        if ((Test-Path -LiteralPath $dll) -and -not ('HiddenDesk' -as [type])) { Add-Type -Path $dll -ErrorAction Stop }
    } catch { }
}

function Get-CreoWindowTitle([int[]]$pids) {
    Initialize-WindowHelper
    try {
        if ('HiddenDesk' -as [type]) {
            $best = [HiddenDesk]::ListWindowsForPids([uint32[]]$pids) | ForEach-Object {
                $p = $_.Split('|'); [pscustomobject]@{ Title = $p[4]; Area = [int]$p[5] * [int]$p[6] }
            } | Where-Object { $_.Title -match 'Creo Parametric' } | Sort-Object Area -Descending | Select-Object -First 1
            if ($best) { return [string]$best.Title }
        }
    } catch { }
    try { foreach ($id in $pids) { $t = [string](Get-Process -Id $id -ErrorAction Stop).MainWindowTitle; if ($t) { return $t } } } catch { }
    return ''
}

function Get-CreoSessions {
    # One object per Creo session (parametric.exe launcher + its xtop.exe), for this Windows session only.
    $mySession = (Get-Process -Id $PID).SessionId
    $all = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -in 'parametric.exe', 'xtop.exe' -and $_.SessionId -eq $mySession })
    $groups = @{}
    foreach ($p in $all) {
        $cmd = [string]$p.CommandLine
        $key = [int]$p.ProcessId
        if ($p.Name -eq 'xtop.exe' -and $cmd -match '-ppid\s+(\d+)') { $key = [int]$Matches[1] }
        if (-not $groups.ContainsKey($key)) { $groups[$key] = New-Object System.Collections.Generic.List[object] }
        $groups[$key].Add($p)
    }
    foreach ($key in $groups.Keys) {
        $procs = $groups[$key]
        $cmds = ($procs | ForEach-Object { [string]$_.CommandLine }) -join ' '
        $started = ($procs | ForEach-Object { $_.CreationDate } | Sort-Object | Select-Object -First 1)
        $xtop = $procs | Where-Object { $_.Name -eq 'xtop.exe' } | Select-Object -First 1
        $title = ''
        if ($xtop) { $title = Get-CreoWindowTitle @([int]$xtop.ProcessId) }
        $isIndexer = $cmds -match $script:IndexerTrailPattern
        $fromPF = [bool]($cmds -match $script:OpenTrailPattern)
        $name = ''
        if ($title) {
            $name = ($title -replace '\s*-\s*Creo Parametric\s*$', '' -replace '\s*\(Active\)', '').Trim()
            if (-not $name -or $name -eq 'Creo Parametric') { $name = 'Creo Parametric (no model open)' }
        }
        if (-not $name -and $fromPF -and $cmds -match $script:OpenTrailPattern) { $name = "part $($Matches[1])" }
        if (-not $name -and $cmds -match '([^\\"\s]+\.(prt|asm|drw)(\.\d+)?)') { $name = $Matches[1] }
        if (-not $name) { $name = 'Creo session' }
        [pscustomobject]@{
            Key                  = [int]$key
            Pids                 = @($procs | ForEach-Object { [int]$_.ProcessId })
            Started              = $started
            Indexer              = [bool]$isIndexer
            OpenedFromPartFinder = $fromPF
            HasWindow            = [bool]$title
            Name                 = $name
        }
    }
}

function Stop-CreoSession($session) {
    # taskkill /T also takes the session's helper processes (creoagent, nmsd) that are its children.
    foreach ($id in $session.Pids) { cmd.exe /d /c "taskkill /PID $id /T /F >nul 2>&1" }
}

function Wait-CreoSessionsGone($sessions, [int]$timeoutSec = 15) {
    # returns the sessions that are STILL alive after the timeout
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    do {
        $alive = @($sessions | Where-Object { @($_.Pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -gt 0 })
        if (-not $alive.Count) { return @() }
        Start-Sleep -Milliseconds 400
    } while ((Get-Date) -lt $deadline)
    return $alive
}

function Remove-LeftoverCreoHelpers {
    # Only when no Creo session is left at all: any creoagent/nmsd then belongs to a session that no longer exists.
    if (@(Get-Process xtop, parametric -ErrorAction SilentlyContinue).Count) { return 0 }
    $mySession = (Get-Process -Id $PID).SessionId
    $n = 0
    Get-Process creoagent, nmsd -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $mySession } | ForEach-Object {
        try { Stop-Process -Id $_.Id -Force -ErrorAction Stop; $n++ } catch { }
    }
    return $n
}

function Close-PartFinderCreoSessions {
    # Close PartFinder's own leftover indexing sessions. Returns how many were closed.
    $mine = @(Get-CreoSessions | Where-Object { $_.Indexer })
    foreach ($s in $mine) { Stop-CreoSession $s }
    if ($mine.Count) { [void](Wait-CreoSessionsGone $mine 15) }
    return $mine.Count
}

if ($Action -eq 'Preflight') {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $result = [ordered]@{ killedOurs = 0; others = @(); error = $null }
    try {
        $result.killedOurs = Close-PartFinderCreoSessions
        $result.others = @(Get-CreoSessions | Where-Object { -not $_.Indexer } | Sort-Object Started | ForEach-Object {
            [ordered]@{
                pid                  = $_.Key
                name                 = $_.Name
                started              = $_.Started.ToString('s')
                ageMinutes           = [int]((Get-Date) - $_.Started).TotalMinutes
                hasWindow            = $_.HasWindow
                openedFromPartFinder = $_.OpenedFromPartFinder
            }
        })
    } catch { $result.error = $_.Exception.Message }
    Write-Output (ConvertTo-Json -InputObject $result -Depth 5 -Compress)
}
