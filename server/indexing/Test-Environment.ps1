<#
.SYNOPSIS
    PartFinder startup self-test. Checks, on THIS PC, everything the indexer depends on and prints one JSON
    object: { "checks": [ { id, label, status: ok|warn|fail|info, detail } ] }.

.DESCRIPTION
    The very first step only uses features that still work under PowerShell's Constrained Language Mode, so a
    locked-down PC produces a clear "PowerShell is restricted" result instead of a cryptic script error.
    Nothing is changed on the PC except short-lived probe files/folders that are removed again.
#>
param(
    [string]$CreoBin = "",
    [string]$AppVersion = ""
)

$ErrorActionPreference = "Continue"
$checks = @()
function Add-Check([string]$id, [string]$label, [string]$status, [string]$detail) {
    # plain hashtables (not [pscustomobject]) so this still works in Constrained Language Mode
    $script:checks += @{ id = $id; label = $label; status = $status; detail = $detail }
}
function Emit { @{ checks = $script:checks } | ConvertTo-Json -Depth 4 -Compress }

# ---- 1. language mode (must work even when PowerShell is restricted) ----
$mode = "$($ExecutionContext.SessionState.LanguageMode)"
if ($mode -ne 'FullLanguage') {
    Add-Check 'language-mode' 'PowerShell language mode' 'fail' ("PowerShell is running in {0} mode (a Windows security policy restricts scripts). PartFinder's indexer cannot run on this PC until IT allows it." -f $mode)
    Emit
    exit 0
}
Add-Check 'language-mode' 'PowerShell language mode' 'ok' ("Full language mode (PowerShell {0})" -f $PSVersionTable.PSVersion)

# ---- 2. execution policy ----
try {
    $pol = Get-ExecutionPolicy -List | ForEach-Object { "{0}={1}" -f $_.Scope, $_.ExecutionPolicy }
    $gp = Get-ExecutionPolicy -List | Where-Object { $_.Scope -in 'MachinePolicy', 'UserPolicy' -and $_.ExecutionPolicy -ne 'Undefined' }
    if ($gp) { Add-Check 'execution-policy' 'Script execution policy' 'warn' ("Group policy sets the execution policy ({0}). The indexer is currently allowed to run, but a stricter policy could block it." -f ($pol -join ', ')) }
    else { Add-Check 'execution-policy' 'Script execution policy' 'ok' ("No group-policy restriction ({0})" -f ($pol -join ', ')) }
} catch { Add-Check 'execution-policy' 'Script execution policy' 'info' "Could not read the execution policy." }

# ---- 3. precompiled helper component ----
$dll = Join-Path $PSScriptRoot 'PartFinderHelper.dll'
$src = Join-Path $PSScriptRoot 'helper\PartFinderHelper.cs'
$helperOk = $false
$err = ''
if (Test-Path -LiteralPath $dll) {
    try {
        Add-Type -Path $dll -ErrorAction Stop; $helperOk = $true
        Add-Check 'helper' 'PartFinder helper component' 'ok' ("Loaded the precompiled helper (v{0}, SHA256 {1}...)" -f [HelperInfo]::Version, (Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash.Substring(0, 12))
    } catch { $err = $_.Exception.Message }
}
if (-not $helperOk -and (Test-Path -LiteralPath $src)) {
    try {
        Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition (Get-Content -Raw -LiteralPath $src) -ErrorAction Stop; $helperOk = $true
        Add-Check 'helper' 'PartFinder helper component' 'warn' 'The precompiled helper is missing or could not be loaded; it was compiled on this PC instead. Reinstall PartFinder to restore it.'
    } catch { $err = "$err $($_.Exception.Message)" }
}
if (-not $helperOk) {
    $why = if ($err.Trim()) { $err.Trim() } else { 'PartFinderHelper.dll was not found next to the scripts (an incomplete install, or security software removed it).' }
    Add-Check 'helper' 'PartFinder helper component' 'fail' ("The helper could not be loaded. {0}" -f $why)
}

# ---- 4/5. hidden desktop + keep-awake (need the helper) ----
if ($helperOk) {
    try { [HiddenDesk]::Open("PartFinderSelfTest"); [HiddenDesk]::Close(); Add-Check 'hidden-desktop' 'Background (hidden) desktop' 'ok' 'Windows allows PartFinder to run Creo on a hidden desktop.' }
    catch { Add-Check 'hidden-desktop' 'Background (hidden) desktop' 'fail' ("Windows refused to create the hidden desktop ({0}). Use 'Show Creo on screen' when indexing." -f $_.Exception.Message) }
    try {
        $r = [KeepAwake]::On(); [KeepAwake]::Off()
        if ($r -ne 0) { Add-Check 'keep-awake' 'Prevent sleep while indexing' 'ok' 'Available.' } else { Add-Check 'keep-awake' 'Prevent sleep while indexing' 'warn' 'Windows did not accept the request to stay awake; the PC may sleep during a long run.' }
    } catch { Add-Check 'keep-awake' 'Prevent sleep while indexing' 'warn' 'Could not request staying awake.' }
}

# ---- 6. Creo ----
function Get-CreoConfigValue([string]$name) {
    try {
        $text = Join-Path (Split-Path (Split-Path (Split-Path $CreoBin))) "Common Files\text"
        foreach ($f in 'config.sup', 'config.pro') {
            $p = Join-Path $text $f
            if (Test-Path -LiteralPath $p) {
                $m = Select-String -LiteralPath $p -Pattern ("^\s*{0}\s+(.+?)\s*$" -f [regex]::Escape($name)) -ErrorAction SilentlyContinue | Select-Object -Last 1
                if ($m) { return $m.Matches[0].Groups[1].Value.Trim() }
            }
        }
    } catch { }
    return $null
}
function Test-DirUsable([string]$dir) {
    try {
        New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop | Out-Null
        $probe = Join-Path $dir ("_probe_{0}.txt" -f [guid]::NewGuid().ToString('N').Substring(0, 8))
        [IO.File]::WriteAllBytes($probe, [Text.Encoding]::ASCII.GetBytes("partfinder-probe"))
        $ok = ([IO.File]::ReadAllBytes($probe).Length -eq 16)
        Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
        return $ok
    } catch { return $false }
}
if (-not $CreoBin -or -not (Test-Path -LiteralPath $CreoBin)) {
    Add-Check 'creo' 'Creo Parametric' 'fail' ("Creo's launcher was not found{0}. Install Creo 9, or set CREO_BIN in the PartFinder settings file." -f $(if ($CreoBin) { " at $CreoBin" } else { "" }))
} else {
    $pe = Join-Path (Split-Path $CreoBin) 'parametric.exe'
    $ver = $null
    if (Test-Path -LiteralPath $pe) { $ver = (Get-Item -LiteralPath $pe).VersionInfo.ProductVersion }
    if ($ver -eq '9.0.7.0') { Add-Check 'creo' 'Creo Parametric' 'ok' ("Creo {0} at {1}" -f $ver, $CreoBin) }
    elseif ($ver) { Add-Check 'creo' 'Creo Parametric' 'warn' ("Creo {0} at {1}. PartFinder's indexing was verified on Creo 9.0.7.0 only; other versions may not work." -f $ver, $CreoBin) }
    else { Add-Check 'creo' 'Creo Parametric' 'warn' ("Creo launcher found at {0}, but its version could not be read." -f $CreoBin) }

    $td = Get-CreoConfigValue 'trail_dir'
    if ($td) {
        if (Test-DirUsable $td) { Add-Check 'creo-trail-dir' "Creo's trail folder" 'ok' ("{0} is writable." -f $td) }
        else { Add-Check 'creo-trail-dir' "Creo's trail folder" 'fail' ("Creo's company configuration writes its logs to {0}, which cannot be created or written to. Creo may not run reliably." -f $td) }
    }
    $dat = Get-CreoConfigValue 'protkdat'
    if ($dat) {
        if (Test-Path -LiteralPath $dat) { Add-Check 'creo-addin' 'Creo company add-in' 'ok' 'The add-in definition file is present.' }
        else { Add-Check 'creo-addin' 'Creo company add-in' 'warn' ("Creo is configured to load an add-in from {0}, but the file is missing." -f $dat) }
    }
}

# ---- 7. where PartFinder keeps its working files ----
$scratch = $null
foreach ($c in @($(if ($td) { Join-Path $td 'pf_trails' }), 'C:\temp\pf_trails', (Join-Path $env:TEMP 'creo_index_trails'))) {
    if ($c -and (Test-DirUsable $c)) { $scratch = $c; break }
}
if ($scratch) { Add-Check 'work-folder' 'Working folder for trail files' 'ok' ("Using {0}" -f $scratch) }
else { Add-Check 'work-folder' 'Working folder for trail files' 'fail' 'No writable location was found for PartFinder trail files.' }

# ---- 8. can we make a folder link (used for unusual folder paths) ----
try {
    $root = if ($scratch) { Join-Path (Split-Path $scratch) 'pf_work' } else { Join-Path $env:TEMP 'pf_work' }
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    $tgt = Join-Path $root ("t_{0}" -f [guid]::NewGuid().ToString('N').Substring(0, 6)); New-Item -ItemType Directory -Path $tgt | Out-Null
    $lnk = "$tgt-link"
    New-Item -ItemType Junction -Path $lnk -Target $tgt -ErrorAction Stop | Out-Null
    cmd.exe /d /c "rmdir `"$lnk`" >nul 2>&1"
    Remove-Item -LiteralPath $tgt -Force -ErrorAction SilentlyContinue
    Add-Check 'folder-links' 'Folder links' 'ok' 'Available (used to work around unusual folder paths).'
} catch { Add-Check 'folder-links' 'Folder links' 'warn' 'Folder links cannot be created here; folders with unusual paths will be copied instead (slower).' }

# ---- 9. context (informational) ----
try { $os = Get-CimInstance Win32_OperatingSystem; Add-Check 'windows' 'Windows' 'info' ("{0}, build {1}" -f $os.Caption, $os.BuildNumber) } catch { }
try { Add-Check 'gpu' 'Graphics' 'info' ((Get-CimInstance Win32_VideoController | ForEach-Object { "{0} (driver {1})" -f $_.Name, $_.DriverVersion }) -join '; ') } catch { }
try { Add-Check 'security' 'Security software' 'info' ((Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop | ForEach-Object { $_.displayName }) -join '; ') } catch { Add-Check 'security' 'Security software' 'info' 'Not readable.' }
Add-Check 'session' 'Session' 'info' ("{0}{1}" -f $(if ($env:SESSIONNAME) { $env:SESSIONNAME } else { 'unknown' }), $(if ($env:SESSIONNAME -like 'RDP-*') { ' (remote desktop - disconnecting may interrupt indexing)' } else { '' }))
try {
    $docs = [Environment]::GetFolderPath('MyDocuments')
    if ($docs -match 'OneDrive') { Add-Check 'onedrive' 'OneDrive' 'info' 'Your Documents folder is synced by OneDrive. Parts stored as "online-only" files download when Creo opens them, which can slow indexing.' }
} catch { }
if ($AppVersion) { Add-Check 'app-version' 'PartFinder version' 'info' $AppVersion }

Emit
exit 0
