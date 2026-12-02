<#
.SYNOPSIS
    Jailbreak Co-op Project - Indexing Agent (Plan A: deterministic script).
    Walks a Creo assembly folder, opens each part/assembly in Creo, captures a
    shaded image, and files it in a picture-repo folder named by part number.

.DESCRIPTION
    Implements Stage 1 (Indexing) of the Natural-Language CAD Part Search proposal.
    Driven by Creo "trail" replay: the script generates trail files on the fly and
    replays them through Creo Parametric, then verifies the output by image hash.

    Robustness (learned from testing, baked in):
      * Parts are processed in small chunks (default 6) in one Creo session each,
        because a single session freezes the display after ~18 models.
      * Every assembly is processed in its OWN Creo session, because opening an
        assembly pre-loads its sub-components into the session and later "opens"
        of those components no longer refresh the display (produces duplicate images).
      * Datum planes / axes / points / coordinate systems are hidden (config.pro)
        for clean product-only images.
      * Self-heal pass (DISABLED by default; -SelfHeal to re-enable): would
        re-capture any missing/duplicate image in a dedicated single-model
        session, but it proved unreliable, so it no longer runs.
      * Incremental: parts already in the repo are skipped unless -Rebuild.

    KNOWN LIMITATION - family-table generics (e.g. 1119950): opening the generic
    pops a "Select Instance" dialog that a pure trail cannot answer reliably.
    Such models are listed in -SkipModels and reported as skipped.

.PARAMETER TargetFolder
    Folder containing the Creo .prt / .asm files (the assembly working directory).

.PARAMETER RepoName
    Name of the picture-repo subfolder created inside TargetFolder. Default "pic_repo".

.PARAMETER Rebuild
    Re-index everything, ignoring images already in the repo. Default is incremental.

.PARAMETER PartChunkSize
    How many parts per Creo session. Keep well below ~18. Default 6.

.PARAMETER SkipModels
    Part numbers to skip (e.g. family-table generics needing manual handling).

.PARAMETER Limit
    For testing: only process the first N models. 0 = all. Default 0.

.EXAMPLE
    .\Index-CreoParts.ps1 -TargetFolder "C:\path\to\assembly_folder"

.NOTES
    Requires: Creo Parametric 9 + a reachable PTC license server (VPN).
    View count: captures THREE views per model - <num>_01.png (default view on
    open), <num>_02.png (FRONT) and <num>_03.png (RIGHT), the named views applied
    via ProCmdNamedViewsGalSelect from this build's verified F7 mapkey.
#>
param(
    [Parameter(Mandatory=$true)][string]$TargetFolder,
    [string]$CreoBin = "C:\Program Files\PTC\Creo 9.0.7.0\Parametric\bin\EngineerII.bat",
    [string]$RepoName = "pic_repo",
    [string]$OutputFolder = "",
    [int]$PartChunkSize = 6,
    [switch]$Rebuild,
    # Self-heal (re-capturing missing/duplicate images in extra Creo sessions) is
    # OFF by default — it was unreliable. Pass -SelfHeal to re-enable it.
    [switch]$SelfHeal,
    [string[]]$SkipModels = @("1119950"),
    [int]$Limit = 0,
    [int]$PartTimeoutSec = 600,
    [int]$AsmTimeoutSec = 360,
    # When this file appears, the script aborts between chunks and closes the
    # Creo it launched. The backend creates it when you press Stop. Defaults to
    # a dotfile in the repo if not supplied.
    [string]$StopFile = "",
    # Troubleshooting: run Creo on the user's normal desktop instead of a hidden one.
    [switch]$Visible,
    # Abort (with diagnostics) when no new screenshot has appeared for this long.
    [int]$StallSec = 150,
    # Testing hooks: skip the automatic location fixes / force a particular work-folder mode.
    [switch]$DisablePathFix,
    [ValidateSet('', 'junction', 'copy')][string]$TestForceWorkDirMode = '',
    # The user agreed (in the app) to PartFinder force-closing every OTHER Creo session on this PC.
    [switch]$CloseOtherCreo,
    # App version, recorded in the diagnostics.
    [string]$AppVersion = ""
)

$ErrorActionPreference = "Stop"

# Constrained Language Mode (a Windows security policy) blocks the .NET calls this script needs. Say so plainly
# instead of failing later with a cryptic error. (Only CLM-safe statements before this point.)
if ("$($ExecutionContext.SessionState.LanguageMode)" -ne 'FullLanguage') {
    Write-Host ("FAILED: PowerShell is restricted on this PC ({0} mode), so PartFinder's indexer cannot run. Ask IT to allow it, or run System check in the app for details." -f $ExecutionContext.SessionState.LanguageMode)
    exit 5
}

function Find-CreoBin {
    # Used only when the configured launcher path does not exist. Prefers the verified build (9.0.7.0), then the
    # newest 9.x, then the newest of anything. Searches the standard Program Files locations.
    $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, "$($env:SystemDrive)\") | Where-Object { $_ }
    $found = @()
    foreach ($r in $roots) {
        $ptc = Join-Path $r 'PTC'
        if (-not (Test-Path -LiteralPath $ptc)) { continue }
        foreach ($d in (Get-ChildItem -LiteralPath $ptc -Directory -ErrorAction SilentlyContinue)) {
            $m = [regex]::Match($d.Name, '^Creo\s+(\d+(\.\d+)*)$')
            if (-not $m.Success) { continue }
            $bat = Join-Path $d.FullName 'Parametric\bin\EngineerII.bat'
            if (Test-Path -LiteralPath $bat) { $found += [pscustomobject]@{ Bin = $bat; Version = [version]$m.Groups[1].Value } }
        }
    }
    if (-not $found.Count) { return $null }
    $exact = $found | Where-Object { $_.Version -eq [version]'9.0.7.0' } | Select-Object -First 1
    if ($exact) { return $exact.Bin }
    $nine = $found | Where-Object { $_.Version.Major -eq 9 } | Sort-Object Version -Descending | Select-Object -First 1
    if ($nine) { return $nine.Bin }
    return ($found | Sort-Object Version -Descending | Select-Object -First 1).Bin
}
if (-not (Test-Path -LiteralPath $CreoBin)) {
    $alt = Find-CreoBin
    if ($alt) { Write-Host ("Creo was not found at the configured path; using {0}" -f $alt); $CreoBin = $alt }
}
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetFolder = (Resolve-Path $TargetFolder).Path
# Output: an explicit -OutputFolder (absolute) wins; otherwise a subfolder inside TargetFolder.
if ($OutputFolder) { $repo = $OutputFolder } else { $repo = Join-Path $TargetFolder $RepoName }
New-Item -ItemType Directory -Force -Path $repo | Out-Null
$repo = (Resolve-Path $repo).Path

# ---- stop signal: a sentinel file the caller creates to abort the run ----
if (-not $StopFile) { $StopFile = Join-Path $repo ".stop-index" }
if (Test-Path -LiteralPath $StopFile) { Remove-Item -LiteralPath $StopFile -Force -ErrorAction SilentlyContinue }
function Test-Stop { Test-Path -LiteralPath $StopFile }

Write-Host "=== Indexing Agent (Plan A) ==="
if ($Visible) { Write-Host "Creo will be shown on screen (troubleshooting mode). Use Stop Indexing to cancel." } else { Write-Host "Creo runs on a hidden desktop - nothing will appear on screen. Use Stop Indexing to cancel." }
Write-Host "Target : $TargetFolder"
Write-Host "Repo   : $repo"

# ============================ other Creo sessions ============================
# PartFinder's Creo cannot start its trail while ANOTHER Creo session is open on this PC (reproduced: it opens to
# its home screen and never replays the trail). So:
#   - PartFinder's own leftover indexing sessions (from earlier runs, often invisible on the hidden desktop)
#     are closed automatically;
#   - any other Creo session is closed ONLY if the user agreed in the app (-CloseOtherCreo); otherwise we stop here.
. (Join-Path $PSScriptRoot 'Creo-Sessions.ps1') -Action None
try {
    $closedOwn = Close-PartFinderCreoSessions
    if ($closedOwn) { Write-Host ("Closed {0} leftover PartFinder Creo session(s) from an earlier run." -f $closedOwn) }
    $otherSessions = @(Get-CreoSessions | Where-Object { -not $_.Indexer })
    if ($otherSessions.Count) {
        $list = ($otherSessions | ForEach-Object { "'{0}' (open {1} min)" -f $_.Name, [int]((Get-Date) - $_.Started).TotalMinutes }) -join '; '
        if (-not $CloseOtherCreo) {
            Write-Host ("FAILED: {0} other Creo session(s) are open on this PC: {1}. PartFinder's Creo cannot run while they are open. Close them, or let PartFinder close them when asked." -f $otherSessions.Count, $list)
            exit 6
        }
        Write-Host ("Closing {0} other Creo session(s), as you agreed: {1}" -f $otherSessions.Count, $list)
        foreach ($s in $otherSessions) { Stop-CreoSession $s }
        $still = @(Wait-CreoSessionsGone $otherSessions 20)
        if ($still.Count) {
            Write-Host ("FAILED: could not close {0} Creo session(s) ({1}). They may belong to another account or need administrator rights - close them manually and try again." -f $still.Count, (($still | ForEach-Object { $_.Name }) -join ', '))
            exit 6
        }
    }
    if ($closedOwn -or $otherSessions.Count) {
        $nHelpers = Remove-LeftoverCreoHelpers
        if ($nHelpers) { Write-Host ("Stopped {0} leftover Creo helper process(es)." -f $nHelpers) }
    }
} catch {
    Write-Host ("WARNING: could not check for other Creo sessions ({0}); continuing." -f $_.Exception.Message)
}

# ============================ location hygiene ============================
# Creo is handed two kinds of paths:
#   1. the startup trail file, passed on its command line UNQUOTED (xtop.exe <trail> -ppid N), and
#   2. its working directory (where it looks for the models and saves the images).
# If either contains spaces, non-ASCII characters, shell metacharacters, sits on a network share, is very
# long, or is somewhere unwritable / locked by security software, Creo can silently ignore the trail and
# idle at its home screen. Every user's %TEMP% and folder choice is different, so we detect problems and
# correct them here automatically - the user is never asked to move anything.

function Test-TrailPathSafe([string]$p) {
    # strict: used unquoted on a command line. Drive letter + letters/digits/_ . ~ - only (8.3 '~' names are fine).
    return [bool]($p -and $p.Length -le 180 -and $p -match '^[A-Za-z]:\\[A-Za-z0-9_.~\-\\]+$')
}

function Test-WorkDirSafe([string]$p) {
    # lenient: Creo only needs this as its working directory. Spaces are fine; non-ASCII (ANSI code-page
    # trouble), UNC/network/removable drives and over-long paths are not.
    if ($p.Length -gt 200) { return $false }
    if ($p -match '[^\x20-\x7E]') { return $false }
    if ($p -notmatch '^[A-Za-z]:\\') { return $false }
    try { if ([IO.DriveInfo]::new($p.Substring(0, 3)).DriveType -ne 'Fixed') { return $false } } catch { return $false }
    return $true
}

function Get-ConfigOption([string]$name) {
    # value of an option in Creo's company-wide config.sup / config.pro (e.g. trail_dir, protkdat)
    try {
        $text = Join-Path (Split-Path (Split-Path (Split-Path $CreoBin))) "Common Files\text"
        foreach ($f in "config.sup", "config.pro") {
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
    # create it (if missing), write a probe file, read it back, remove it
    try {
        New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop | Out-Null
        $probe = Join-Path $dir ("_probe_{0}.txt" -f [guid]::NewGuid().ToString('N').Substring(0, 8))
        $bytes = [Text.Encoding]::ASCII.GetBytes("partfinder-probe")
        [IO.File]::WriteAllBytes($probe, $bytes)
        $back = [IO.File]::ReadAllBytes($probe)
        Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
        return ($back.Length -eq $bytes.Length)
    } catch { return $false }
}

function Get-ShortPath([string]$p) {
    try {
        if (Test-Path -LiteralPath $p -PathType Container) {
            $fso = New-Object -ComObject Scripting.FileSystemObject
            return $fso.GetFolder($p).ShortPath
        }
    } catch { }
    return $p
}

function Select-TrailDir([string[]]$exclude = @()) {
    # First folder (in preference order) that is safe to put on a command line AND that we can write and read back.
    $cands = New-Object System.Collections.Generic.List[object]
    $td = Get-ConfigOption 'trail_dir'
    if ($td) { $cands.Add(@{ Path = (Join-Path $td 'pf_trails'); Why = "Creo's own trail folder" }) }
    if ($env:TEMP) {
        $cands.Add(@{ Path = (Join-Path (Get-ShortPath $env:TEMP) 'creo_index_trails'); Why = "the temp folder (short name)" })
        $cands.Add(@{ Path = (Join-Path $env:TEMP 'creo_index_trails'); Why = "the temp folder" })
    }
    $cands.Add(@{ Path = 'C:\temp\pf_trails'; Why = 'C:\temp' })
    if ($env:PUBLIC)      { $cands.Add(@{ Path = (Join-Path $env:PUBLIC 'PartFinder\trails'); Why = 'the shared Public folder' }) }
    if ($env:ProgramData) { $cands.Add(@{ Path = (Join-Path $env:ProgramData 'PartFinder\trails'); Why = 'ProgramData' }) }
    foreach ($c in $cands) {
        if ($exclude -contains $c.Path) { continue }
        if (-not (Test-TrailPathSafe $c.Path)) { continue }
        if (Test-DirUsable $c.Path) { return $c }
    }
    return $null
}

function Confirm-TrailReadable([string]$path, [long]$expectedLen) {
    # An exclusive open fails while anything else (antivirus scan, sync client) still holds the file, so a
    # success means the trail is complete on disk and nothing is going to grab it as Creo starts.
    for ($i = 0; $i -lt 20; $i++) {
        try {
            $fs = [IO.File]::Open($path, 'Open', 'Read', 'None')
            try { if ($fs.Length -eq $expectedLen) { return $true } } finally { $fs.Close() }
        } catch { }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Write-TrailFile([string]$path, [string]$text) {
    # Write the trail, then prove it is complete and unlocked before Creo is started. If this location is
    # unreliable on this PC (locked, unwritable, silently altered), move to the next safe folder automatically.
    $bytes = [Text.Encoding]::ASCII.GetBytes($text)
    $cur = $path
    $tried = @()
    for ($attempt = 0; $attempt -lt 4; $attempt++) {
        try {
            New-Item -ItemType Directory -Force -Path (Split-Path $cur) | Out-Null
            [IO.File]::WriteAllBytes($cur, $bytes)
            if (Confirm-TrailReadable $cur $bytes.Length) { Start-Sleep -Milliseconds 300; return $cur }
        } catch { }
        $tried += (Split-Path $cur)
        $alt = Select-TrailDir -exclude $tried
        if (-not $alt) { break }
        Write-Host ("Trail file was not reliably readable in {0}; using {1} ({2})" -f (Split-Path $cur), $alt.Path, $alt.Why)
        $cur = Join-Path $alt.Path (Split-Path $path -Leaf)
        $script:trailDir = $alt.Path
    }
    [IO.File]::WriteAllBytes($path, $bytes)   # last resort: the original location
    return $path
}

# ---- choose the trail folder ----
$trailInfo = Select-TrailDir
if ($trailInfo) {
    $trailDir = $trailInfo.Path
    Write-Host ("Trail files: {0}  ({1})" -f $trailDir, $trailInfo.Why)
} else {
    $trailDir = Join-Path $env:TEMP "creo_index_trails"
    New-Item -ItemType Directory -Force -Path $trailDir | Out-Null
    Write-Host ("WARNING: no safe trail folder found; using {0}" -f $trailDir)
}
Get-ChildItem -LiteralPath $trailDir -Filter '*.txt' -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^(parts|asm|fix)_\d+\.txt$' } | Remove-Item -Force -ErrorAction SilentlyContinue

# ---- pre-flight: things that make Creo misbehave silently ----
$creoTrailDir = Get-ConfigOption 'trail_dir'
if ($creoTrailDir -and -not (Test-DirUsable $creoTrailDir)) {
    Write-Host ("WARNING: Creo's own trail folder '{0}' cannot be created or written to - Creo may not run reliably on this PC." -f $creoTrailDir)
}
$addinDat = Get-ConfigOption 'protkdat'
if ($addinDat -and -not (Test-Path -LiteralPath $addinDat)) {
    Write-Host ("WARNING: Creo's company add-in definition '{0}' is missing." -f $addinDat)
}

# ---- choose the folder Creo is started in ----
# $CreoDir : the working directory Creo is given.   $ScanDir : where the images it saves appear.
$CreoDir = $TargetFolder
$ScanDir = $TargetFolder
$script:WorkMode = 'direct'      # direct | junction | copy
$script:WorkLink = $null         # junction to remove at the end
$script:WorkCopy = $null         # copy to remove at the end
if ($TestForceWorkDirMode -or (-not $DisablePathFix -and -not (Test-WorkDirSafe $TargetFolder))) {
    $why = if ($TargetFolder -match '[^\x20-\x7E]') { "contains special characters" } elseif ($TargetFolder.Length -gt 200) { "is very long" } elseif ($TargetFolder -match '^\\\\') { "is on a network share" } else { "is not on a local fixed drive" }
    $workRoot = Join-Path (Split-Path $trailDir) 'pf_work'
    if (-not (Test-TrailPathSafe $workRoot) -or -not (Test-DirUsable $workRoot)) { $workRoot = 'C:\temp\pf_work' }
    if (Test-DirUsable $workRoot) {
        $tag = [BitConverter]::ToString([Security.Cryptography.MD5]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($TargetFolder))).Replace('-', '').Substring(0, 8).ToLower()
        $isLocal = $false
        try { $isLocal = ($TargetFolder -match '^[A-Za-z]:\\') -and ([IO.DriveInfo]::new($TargetFolder.Substring(0, 3)).DriveType -eq 'Fixed') } catch { }
        $mode = if ($TestForceWorkDirMode) { $TestForceWorkDirMode } elseif ($isLocal) { 'junction' } else { 'copy' }
        if ($mode -eq 'junction') {
            $link = Join-Path $workRoot ("w$tag")
            if (Test-Path -LiteralPath $link) { cmd.exe /d /c "rmdir `"$link`" >nul 2>&1" }   # stale link from an earlier run (removes the link only)
            try {
                New-Item -ItemType Junction -Path $link -Target $TargetFolder -ErrorAction Stop | Out-Null
                $sample = Get-ChildItem -LiteralPath $TargetFolder -File -ErrorAction SilentlyContinue | Select-Object -First 1
                if (-not $sample -or (Test-Path -LiteralPath (Join-Path $link $sample.Name))) {
                    $CreoDir = $link; $script:WorkMode = 'junction'; $script:WorkLink = $link
                    Write-Host ("Folder path {0}; Creo will use the safe link {1} instead (your files are not moved)." -f $why, $link)
                } else { cmd.exe /d /c "rmdir `"$link`" >nul 2>&1"; $mode = 'copy' }
            } catch { $mode = 'copy' }
        }
        if ($mode -eq 'copy') {
            $copy = Join-Path $workRoot ("c$tag")
            if (Test-Path -LiteralPath $copy) { Remove-Item -LiteralPath $copy -Recurse -Force -ErrorAction SilentlyContinue }
            New-Item -ItemType Directory -Force -Path $copy | Out-Null
            $files = @(Get-ChildItem -LiteralPath $TargetFolder -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch '_0\d\.png$' })
            $mb = [math]::Round((($files | Measure-Object Length -Sum).Sum) / 1MB, 1)
            Write-Host ("Folder path {0}; copying {1} file(s) ({2} MB) to a safe working folder {3} for Creo (the originals are untouched)." -f $why, $files.Count, $mb, $copy)
            $files | Copy-Item -Destination $copy -Force
            $CreoDir = $copy; $ScanDir = $copy; $script:WorkMode = 'copy'; $script:WorkCopy = $copy
        }
    } else {
        Write-Host "WARNING: the folder path is unusual but no safe working location could be created; trying it as-is."
    }
}

function Remove-WorkArea {
    # junction: remove the LINK only (rmdir never follows it); copy: remove the working copy
    if ($script:WorkLink -and (Test-Path -LiteralPath $script:WorkLink)) { cmd.exe /d /c "rmdir `"$($script:WorkLink)`" >nul 2>&1" }
    if ($script:WorkCopy -and (Test-Path -LiteralPath $script:WorkCopy)) { Remove-Item -LiteralPath $script:WorkCopy -Recurse -Force -ErrorAction SilentlyContinue }
}


# ---- place datum-off config.pro in the working dir so images are clean ----
$cfg = @"
display_planes no
display_axes no
display_points no
display_coord_sys no
spin_center_display no
"@
[System.IO.File]::WriteAllText((Join-Path $CreoDir "config.pro"), $cfg, [System.Text.Encoding]::ASCII)

# ---- trail block: open a model, capture three views: the default view on open
#      (_01), FRONT (_02), and RIGHT (_03). New-Trail appends the exit. ----
# The named-view lines come from a verified F7 mapkey on this Creo 9:
#     ~ Command `ProCmdNamedViewsGalSelect` `FRONT`   (and `RIGHT`)
$block = @'
~ Command `ProCmdModelOpen`
~ Select `file_open` `Ph_list.Filelist` 1 `@@FILE@@`
~ Activate `file_open` `Ph_list.Filelist` 1 `@@FILE@@`
~ Command `ProCmdModelSaveAs`
~ Input `file_saveas` `Inputname` `@@NUM@@_01`
~ Update `file_saveas` `Inputname` `@@NUM@@_01`
~ Select `file_saveas` `type_option` 1 `db_564`
~ Activate `file_saveas` `OK`
~ Activate `shd_img_param` `OK`
~ Command `ProCmdNamedViewsGalSelect` `FRONT`
~ Command `ProCmdModelSaveAs`
~ Input `file_saveas` `Inputname` `@@NUM@@_02`
~ Update `file_saveas` `Inputname` `@@NUM@@_02`
~ Select `file_saveas` `type_option` 1 `db_564`
~ Activate `file_saveas` `OK`
~ Activate `shd_img_param` `OK`
~ Command `ProCmdNamedViewsGalSelect` `RIGHT`
~ Command `ProCmdModelSaveAs`
~ Input `file_saveas` `Inputname` `@@NUM@@_03`
~ Update `file_saveas` `Inputname` `@@NUM@@_03`
~ Select `file_saveas` `type_option` 1 `db_564`
~ Activate `file_saveas` `OK`
~ Activate `shd_img_param` `OK`
'@

function New-Trail([string[]]$names, [string]$path) {
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine('!trail file version No. 2020')
    [void]$sb.AppendLine('!Indexing Agent generated trail')
    foreach ($n in $names) {
        $num = $n -replace '\.(prt|asm)$',''
        [void]$sb.AppendLine($block.Replace('@@FILE@@',$n).Replace('@@NUM@@',$num))
    }
    [void]$sb.AppendLine('~ Command `ProCmdOSExit`')
    [void]$sb.AppendLine('~ Activate `UI Message Dialog` `yes`')
    return (Write-TrailFile $path $sb.ToString())
}

# ---- Run Creo on a private, never-displayed Win32 desktop (unless -Visible) ----
# CreateDesktop makes a desktop object in this window station that the user
# cannot see or switch to; processes started with lpDesktop set to it (and
# their children) draw there, so nothing appears on the user's screen.
# Because nobody can see it, a stuck Creo (license/VPN error, first-run dialog,
# graphics warning) looks like a silent hang - so we also enumerate and capture
# the windows on that desktop (ListWindows / Capture) to explain a stall.
# The Windows calls we need live in PartFinderHelper.dll, compiled ONCE at build time (server/scripts/build-helper.cjs),
# so nothing is compiled on this PC at run time. If the DLL is missing (e.g. a source checkout that was never built)
# we fall back to compiling helper\PartFinderHelper.cs, and say so in the log.
function Import-PartFinderHelper {
    $dll = Join-Path $PSScriptRoot 'PartFinderHelper.dll'
    $src = Join-Path $PSScriptRoot 'helper\PartFinderHelper.cs'
    $err = ''
    if (Test-Path -LiteralPath $dll) {
        try { Add-Type -Path $dll -ErrorAction Stop; return @{ ok = $true; mode = 'precompiled'; path = $dll } } catch { $err = $_.Exception.Message }
    }
    if (Test-Path -LiteralPath $src) {
        try { Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition (Get-Content -Raw -LiteralPath $src) -ErrorAction Stop; return @{ ok = $true; mode = 'compiled at run time (precompiled helper missing or unloadable)'; path = $src } } catch { $err = "$err $($_.Exception.Message)" }
    }
    return @{ ok = $false; error = $err.Trim() }
}
$script:helper = Import-PartFinderHelper
if (-not $script:helper.ok) {
    Write-Host ("FAILED: PartFinder's helper component could not be loaded ({0}). A Windows security policy may be blocking it - use System check in the app for details." -f $script:helper.error)
    exit 4
}
Write-Host ("Helper: {0}" -f $script:helper.mode)
[HiddenDesk]::Open("PartFinderIndex")

# Keep Windows awake for the length of the run (a laptop that sleeps mid-index would stall Creo).
$script:awake = $false
try { if ([KeepAwake]::On() -ne 0) { $script:awake = $true; Write-Host "Keeping this PC awake while indexing." } } catch { }
if ($env:SESSIONNAME -like 'RDP-*') { Write-Host "NOTE: this is a remote desktop session - disconnecting may interrupt indexing." }
$script:lastLockCheck = 0
$script:wasLocked = $false
function Update-LockNote {
    # LogonUI.exe only runs while the workstation is locked / at the sign-in screen
    $locked = [bool](Get-Process LogonUI -ErrorAction SilentlyContinue)
    if ($locked -and -not $script:wasLocked) { Write-Host "NOTE: the screen is locked - if indexing stalls, unlock the PC." }
    if (-not $locked -and $script:wasLocked) { Write-Host "NOTE: the screen is unlocked." }
    $script:wasLocked = $locked
}

$script:failReason = $null
$diagDir = Join-Path $repo "_diagnostics"
$script:diagN = 0
$script:launchTime = Get-Date
$script:ourPids = @()
$script:currentTrail = $null

# Creo processes that existed before we launched (e.g. the user's own interactive
# session). We only ever wait on / kill the ones that appear AFTER our launch.
function Get-CreoPids { @(Get-Process xtop,parametric -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) }
function Stop-OurCreo([int[]]$before) {
    foreach ($id in (Get-CreoPids | Where-Object { $_ -notin $before })) {
        # via cmd so a 'process not found' (already gone with its parent) is not a PowerShell error
        cmd.exe /d /c "taskkill /PID $id /T /F >nul 2>&1"   # /T: include children
    }
    Start-Sleep 2
}

# Explain a stall. Everything is best-effort (a diagnostics failure must never hide the real failure):
#   - the windows Creo is showing (hidden desktop, or the normal desktop in -Visible mode) + screenshots of them
#   - Creo's OWN trail file (it writes to the company 'trail_dir', usually C:\temp - not the run folder),
#     any traceback.log, std.out, and the trail we asked it to replay
#   - a system report: command lines Creo was started with, process state, GPU/session, security software,
#     license environment, the company add-in's files, and the state of the folders/paths we handed Creo.
function Find-CreoOwnTrail([int[]]$pids, [datetime]$since) {
    $dirs = @((Get-ConfigOption 'trail_dir'), 'C:\temp', $CreoDir, $env:TEMP) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique
    $best = $null
    foreach ($d in $dirs) {
        $recent = Get-ChildItem -LiteralPath $d -Filter 'trail.txt*' -File -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -ge $since.AddSeconds(-10) } | Sort-Object LastWriteTime -Descending | Select-Object -First 8
        foreach ($f in $recent) {
            $head = @(Get-Content -LiteralPath $f.FullName -TotalCount 14 -ErrorAction SilentlyContinue)
            $line = $head | Where-Object { $_ -match 'Process ID:\s*\d+' } | Select-Object -First 1
            if ($line -match 'Process ID:\s*(\d+)' -and ($pids -contains [int]$Matches[1])) { return $f }
            if (-not $best) { $best = $f }
        }
    }
    return $best
}

function Get-SystemReport {
    $sb = New-Object System.Text.StringBuilder
    function Add([string]$s) { [void]$sb.AppendLine($s) }
    function Section([string]$t) { Add ""; Add ("=== {0} ===" -f $t) }
    Add ("PartFinder indexing diagnostics - {0}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
    Add ("Run mode: {0};  work-folder mode: {1};  stall limit: {2}s" -f $(if ($Visible) { 'visible' } else { 'hidden desktop' }), $script:WorkMode, $StallSec)
    Add ("App version: {0}" -f $(if ($AppVersion) { $AppVersion } else { '(not supplied)' }))
    Add ("Helper: {0}  ({1}, helper v{2})" -f $script:helper.mode, $script:helper.path, [HelperInfo]::Version)
    Add ("PowerShell {0}; .NET Framework release {1}; language mode {2}" -f $PSVersionTable.PSVersion, (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -ErrorAction SilentlyContinue).Release, $ExecutionContext.SessionState.LanguageMode)
    try {
        $pe = Join-Path (Split-Path $CreoBin) 'parametric.exe'
        if (Test-Path -LiteralPath $pe) { Add ("Creo: {0}  (parametric.exe product version {1})" -f $CreoBin, (Get-Item -LiteralPath $pe).VersionInfo.ProductVersion) } else { Add ("Creo launcher: {0}" -f $CreoBin) }
    } catch { }
    if ($script:lastPhase) { Add ("Startup phase at stall: Creo window up = {0}; Creo began our trail = {1}" -f $script:lastPhase.WindowUp, $script:lastPhase.TrailStarted) }
    Add ("Keep-awake active: {0}" -f $script:awake)
    Section "Paths handed to Creo"
    Add ("Target folder : {0}" -f $TargetFolder)
    Add ("Creo work dir : {0}" -f $CreoDir)
    Add ("Trail folder  : {0}" -f $trailDir)
    Add ("TEMP / TMP    : {0} / {1}" -f $env:TEMP, $env:TMP)
    Add ("trail_dir (Creo company config): {0}" -f (Get-ConfigOption 'trail_dir'))
    Add ("Trail path safe for command line: {0}" -f (Test-TrailPathSafe $trailDir))
    Add ("Work dir safe: {0}" -f (Test-WorkDirSafe $CreoDir))
    if ($script:currentTrail) {
        try {
            $ti = Get-Item -LiteralPath $script:currentTrail -ErrorAction Stop
            Add ("Replayed trail: {0}  ({1} bytes, written {2}, SHA256 {3})" -f $ti.FullName, $ti.Length, $ti.LastWriteTime, (Get-FileHash -LiteralPath $ti.FullName -Algorithm SHA256).Hash)
        } catch { Add ("Replayed trail: {0}  (cannot read: {1})" -f $script:currentTrail, $_.Exception.Message) }
    }
    try {
        foreach ($root in (@($TargetFolder, $trailDir) | ForEach-Object { $_.Substring(0, 3).ToUpper() } | Select-Object -Unique)) {
            $drive = [IO.DriveInfo]::new($root)
            Add ("Drive {0} {1}: {2} GB free of {3} GB" -f $drive.Name, $drive.DriveType, [math]::Round($drive.AvailableFreeSpace / 1GB, 1), [math]::Round($drive.TotalSize / 1GB, 1))
        }
    } catch { }
    Section "Creo processes"
    try {
        Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -match '^(parametric|xtop|nmsd|creoagent|PTC.*)\.exe$' -or ($_.Name -eq 'cmd.exe' -and $_.CommandLine -match 'EngineerII|xtop|nmsd') } | ForEach-Object {
            $gp = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
            Add ("{0} pid {1} parent {2} started {3}  responding={4} cpu={5}s mem={6}MB threads={7}" -f $_.Name, $_.ProcessId, $_.ParentProcessId, $_.CreationDate, $gp.Responding, [math]::Round($gp.CPU, 1), [math]::Round($gp.WorkingSet64 / 1MB), $gp.Threads.Count)
            Add ("    cmd: {0}" -f $_.CommandLine)
        }
    } catch { Add ("(could not read process list: {0})" -f $_.Exception.Message) }
    Section "Computer"
    try { $os = Get-CimInstance Win32_OperatingSystem; Add ("OS: {0} build {1}" -f $os.Caption, $os.BuildNumber) } catch { }
    Add ("Session: {0}   (remote client: {1})" -f $env:SESSIONNAME, $env:CLIENTNAME)
    try { Get-CimInstance Win32_VideoController | ForEach-Object { Add ("GPU: {0}  driver {1} ({2})  {3}x{4}" -f $_.Name, $_.DriverVersion, $_.DriverDate, $_.CurrentHorizontalResolution, $_.CurrentVerticalResolution) } } catch { }
    try { Add ("Security software: {0}" -f ((Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop | ForEach-Object { $_.displayName }) -join '; ')) } catch { Add "Security software: (not readable)" }
    foreach ($v in 'LM_LICENSE_FILE', 'PTC_D_LICENSE_FILE', 'PTC_LICENSE_FILE', 'CREOPMA_LICENSE_FILE') {
        $val = [Environment]::GetEnvironmentVariable($v); if ($val) { Add ("{0} = {1}" -f $v, $val) }
    }
    Section "Creo company add-in"
    try {
        $dat = Get-ConfigOption 'protkdat'
        Add ("protkdat: {0}  exists={1}" -f $dat, ($dat -and (Test-Path -LiteralPath $dat)))
        if ($dat -and (Test-Path -LiteralPath $dat)) {
            $exe = (Get-Content -LiteralPath $dat | Where-Object { $_ -match '^\s*EXEC_FILE\s+(.+)$' } | Select-Object -First 1) -replace '^\s*EXEC_FILE\s+', ''
            $exe = $exe.Replace('$PRO_MACHINE_TYPE', 'x86e_win64')
            if (Test-Path -LiteralPath $exe) { $ei = Get-Item -LiteralPath $exe; Add ("add-in dll: {0}  {1} bytes  {2}  SHA256 {3}" -f $ei.FullName, $ei.Length, $ei.LastWriteTime, (Get-FileHash -LiteralPath $ei.FullName -Algorithm SHA256).Hash) }
            else { Add ("add-in dll missing: {0}" -f $exe) }
        }
    } catch { Add ("(add-in check failed: {0})" -f $_.Exception.Message) }
    return $sb.ToString()
}

function Get-StartupPhase {
    # How far did Creo get? (1) its window appeared, (2) it began replaying OUR trail (its own trail log then
    # contains replayed '~ Command' lines). The unexplained startup failure is: window up, trail never started.
    $win = $false
    try {
        $raw = if ($Visible) { [HiddenDesk]::ListWindowsForPids([uint32[]]@($script:ourPids)) } else { [HiddenDesk]::ListWindows() }
        $win = [bool](@($raw | Where-Object { $p = $_.Split('|'); ($p[2] -eq '1') -and ($p[4] -match 'Creo Parametric') }).Count)
    } catch { }
    $started = $false
    try {
        $own = Find-CreoOwnTrail -pids @($script:ourPids) -since $script:launchTime
        if ($own) { $started = [bool](Select-String -LiteralPath $own.FullName -Pattern '^~ (Command|Select|Activate|Input)' -Quiet) }
    } catch { }
    return [pscustomobject]@{ WindowUp = $win; TrailStarted = $started }
}

function Write-StallDiagnostics([string]$why) {
    $script:diagN++
    $n = $script:diagN
    New-Item -ItemType Directory -Force -Path $diagDir | Out-Null
    $phase = Get-StartupPhase
    $script:lastPhase = $phase
    $titles = New-Object System.Collections.Generic.List[string]
    $where = if ($Visible) { "on your screen" } else { "on its hidden desktop" }
    Write-Host ("    --- what Creo is showing ({0}) ---" -f $where)
    try {
        $raw = if ($Visible) { [HiddenDesk]::ListWindowsForPids([uint32[]]@($script:ourPids)) } else { [HiddenDesk]::ListWindows() }
        $rows = @($raw | ForEach-Object {
            $p = $_.Split('|'); [pscustomobject]@{ Hwnd = [long]$p[0]; Pid = [int]$p[1]; Vis = ($p[2] -eq '1'); Class = $p[3]; Title = $p[4]; W = [int]$p[5]; H = [int]$p[6] }
        } | Where-Object { $_.Vis -and $_.W -gt 1 -and $_.H -gt 1 })
        if (-not $rows.Count) { Write-Host "    (no visible windows - Creo may not have created its UI at all)" }
        foreach ($r in ($rows | Select-Object -First 15)) {
            $pn = (Get-Process -Id $r.Pid -ErrorAction SilentlyContinue).ProcessName
            $t = if ($r.Title) { "'{0}'" -f $r.Title } else { "(untitled)" }
            Write-Host ("    window: {0}  [{1}, class {2}, {3}x{4}]" -f $t, $pn, $r.Class, $r.W, $r.H)
            if ($r.Title -and $titles.Count -lt 3) { $titles.Add($r.Title) }
        }
        $shot = 0
        foreach ($r in ($rows | Sort-Object { $_.W * $_.H } -Descending | Select-Object -First 4)) {
            if ([HiddenDesk]::Capture($r.Hwnd, (Join-Path $diagDir ("stall{0}_window{1}.png" -f $n, $shot)))) { $shot++ }
        }
    } catch { Write-Host ("    (could not list Creo's windows: {0})" -f $_.Exception.Message); $shot = 0 }
    # Creo's own trail (company config sends it to trail_dir, e.g. C:\temp), traceback and std.out
    $own = $null
    try { $own = Find-CreoOwnTrail -pids @($script:ourPids) -since $script:launchTime } catch { }
    if ($own) {
        $dest = Join-Path $diagDir ("stall{0}_creo_trail.txt" -f $n)
        if ($own.Length -gt 1.5MB) { (Get-Content -LiteralPath $own.FullName -TotalCount 100) + "...[truncated: file is $($own.Length) bytes]..." + (Get-Content -LiteralPath $own.FullName -Tail 1500) | Set-Content -LiteralPath $dest -Encoding UTF8 }
        else { Copy-Item -LiteralPath $own.FullName $dest -Force -ErrorAction SilentlyContinue }
    }
    foreach ($tb in (Join-Path $ScanDir 'traceback.log'), (Join-Path $CreoDir 'traceback.log')) {
        if ((Test-Path -LiteralPath $tb) -and ((Get-Item -LiteralPath $tb).LastWriteTime -ge $script:launchTime.AddSeconds(-10))) { Copy-Item -LiteralPath $tb (Join-Path $diagDir ("stall{0}_traceback.log" -f $n)) -Force -ErrorAction SilentlyContinue; break }
    }
    if ($script:currentTrail -and (Test-Path -LiteralPath $script:currentTrail)) { Copy-Item -LiteralPath $script:currentTrail (Join-Path $diagDir ("stall{0}_replayed_{1}" -f $n, (Split-Path $script:currentTrail -Leaf))) -Force -ErrorAction SilentlyContinue }
    $so = Join-Path $ScanDir "std.out"
    if (Test-Path -LiteralPath $so) { Copy-Item -LiteralPath $so (Join-Path $diagDir ("stall{0}_std.out" -f $n)) -Force -ErrorAction SilentlyContinue }
    try { Get-SystemReport | Set-Content -LiteralPath (Join-Path $diagDir ("stall{0}_system.txt" -f $n)) -Encoding UTF8 } catch { }
    Write-Host ("    diagnostics saved to: {0}" -f $diagDir)
    $detail = if ($titles.Count) { " Creo is showing: " + (($titles | ForEach-Object { "'$_'" }) -join ', ') + "." } else { "" }
    $phaseText = if ($why -match 'did not start') { "" } elseif (-not $phase.WindowUp) { " Creo did not show its window." } elseif (-not $phase.TrailStarted) { " Creo opened but never started the indexing trail." } else { "" }
    $script:failReason = "$why$phaseText$detail Details were saved to the _diagnostics folder inside the index folder - please send that folder to the PartFinder team. You can also try again with 'Show Creo on screen' ticked."
    try {
        $strangers = @(Get-CreoSessions | Where-Object { -not $_.Indexer })
        if ($strangers.Count) { $script:failReason += (" Another Creo session is open on this PC ('{0}'), which stops PartFinder's Creo from starting - close it and try again." -f (($strangers | ForEach-Object { $_.Name }) -join "', '")) }
    } catch { }
}

function Move-Captured { Get-ChildItem $ScanDir -Filter '*_0?.png' -ErrorAction SilentlyContinue | Move-Item -Destination $repo -Force -ErrorAction SilentlyContinue }

function Invoke-CreoTrail([string]$path, [int]$timeoutSec, [string]$label, [int]$expected = 0) {
    if (Test-Stop) { return "stopped" }
    Write-Host ("  run: {0}" -f $label)
    $before = @(Get-CreoPids)
    $script:currentTrail = $path
    $script:launchTime = Get-Date
    $script:ourPids = @()
    [void][HiddenDesk]::Start(('cmd.exe /d /s /c ""{0}" "{1}""' -f $CreoBin, $path), $CreoDir, [bool]$Visible)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $lastProgress = $sw.Elapsed.TotalSeconds
    $announced = @{}
    $seenCreo = $false
    $script:lastLockCheck = 0
    while ($true) {
        Start-Sleep -Seconds 2
        if (($sw.Elapsed.TotalSeconds - $script:lastLockCheck) -ge 30) { $script:lastLockCheck = $sw.Elapsed.TotalSeconds; Update-LockNote }
        Get-ChildItem $ScanDir -Filter '*_0?.png' -ErrorAction SilentlyContinue | ForEach-Object {
            if (-not $announced.ContainsKey($_.Name)) { $announced[$_.Name] = 1; $lastProgress = $sw.Elapsed.TotalSeconds; Write-Host ("    captured {0}" -f $_.Name) }
        }
        if (Test-Stop) {
            Write-Host "    STOP requested - closing Creo"
            Stop-OurCreo $before
            return "stopped"
        }
        $ours = @(Get-CreoPids | Where-Object { $_ -notin $before })
        if ($ours.Count) { $script:ourPids = @($script:ourPids + $ours | Select-Object -Unique) }
        if ($ours.Count) { $seenCreo = $true }
        elseif ($seenCreo -or $sw.Elapsed.TotalSeconds -gt 45) {
            if (-not $seenCreo) { Write-Host "    Creo never started"; Write-StallDiagnostics "Creo did not start within 45 seconds."; return "stalled" }
            break   # our Creo has exited
        }
        $idle = $sw.Elapsed.TotalSeconds - $lastProgress
        $hung = ($ours.Count -and (($idle -ge $StallSec) -or ($sw.Elapsed.TotalSeconds -ge $timeoutSec)))
        if ($hung -and $expected -gt 0 -and $announced.Count -ge $expected) {
            # every image is already on disk - Creo just did not close itself (e.g. an exit prompt)
            Write-Host "    all images captured but Creo did not exit on its own - closing it"
            Stop-OurCreo $before; Move-Captured; return "ok"
        }
        if ($ours.Count -and $idle -ge $StallSec) {
            Write-Host ("    STALL - no new screenshot for {0}s - closing Creo" -f [int]$idle)
            Write-StallDiagnostics ("Creo stopped making progress (no new screenshot for {0} seconds)." -f [int]$idle)
            Stop-OurCreo $before; Move-Captured
            return "stalled"
        }
        if ($ours.Count -and $sw.Elapsed.TotalSeconds -ge $timeoutSec) {
            Write-Host "    TIMEOUT - closing Creo"
            Write-StallDiagnostics ("Creo did not finish within {0} seconds." -f $timeoutSec)
            Stop-OurCreo $before; Move-Captured
            return "stalled"
        }
    }
    if ($announced.Count -eq 0) {
        Write-Host "    Creo exited without capturing anything"
        Write-StallDiagnostics "Creo exited without capturing any screenshots."
        return "stalled"
    }
    # move any freshly-saved images into the repo (proposal: "move screenshots to repo")
    Move-Captured
    return "ok"
}

# ---- enumerate models ----
$all = Get-ChildItem $TargetFolder -File |
    Where-Object { $_.Name -match '\.(prt|asm)\.\d+$' } |
    ForEach-Object { $_.Name -replace '\.\d+$','' } | Sort-Object -Unique
$parts = @($all | Where-Object { $_ -match '\.prt$' })
$asms  = @($all | Where-Object { $_ -match '\.asm$' })

# apply skip list
$parts = @($parts | Where-Object { ($_ -replace '\.prt$','') -notin $SkipModels })
$asms  = @($asms  | Where-Object { ($_ -replace '\.asm$','') -notin $SkipModels })

# incremental: skip models that already have ALL THREE views (unless -Rebuild)
function Test-AllViews([string]$partNumber) {
    (Test-Path (Join-Path $repo ($partNumber + "_01.png"))) -and
    (Test-Path (Join-Path $repo ($partNumber + "_02.png"))) -and
    (Test-Path (Join-Path $repo ($partNumber + "_03.png")))
}
if (-not $Rebuild) {
    $parts = @($parts | Where-Object { -not (Test-AllViews ($_ -replace '\.prt$','')) })
    $asms  = @($asms  | Where-Object { -not (Test-AllViews ($_ -replace '\.asm$','')) })
}

# optional test limit
if ($Limit -gt 0) { $parts = @($parts | Select-Object -First $Limit); $asms = @() }

Write-Host ("To index -> parts: {0}, assemblies: {1}  (skipped: {2})" -f $parts.Count, $asms.Count, ($SkipModels -join ','))
if ($parts.Count -eq 0 -and $asms.Count -eq 0) { Write-Host "Nothing to do (all indexed). Use -Rebuild to force."; }

# clean any stray pngs in the working dir before we start
Get-ChildItem $ScanDir -Filter '*_0?.png' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

# ---- parts in chunks ----
$ci = 0
for ($x=0; $x -lt $parts.Count; $x += $PartChunkSize) {
    if (Test-Stop) { break }
    $ci++
    $grp = @($parts[$x..([Math]::Min($x+$PartChunkSize-1, $parts.Count-1))])
    $tp = Join-Path $trailDir ("parts_$ci.txt")
    $tp = New-Trail $grp $tp
    $r = Invoke-CreoTrail $tp $PartTimeoutSec ("parts chunk $ci ($($grp.Count))") ($grp.Count * 3)
    if ($r -eq 'stopped') { break }
    if ($r -eq 'stalled') { break }
}
# ---- assemblies: one session each ----
$ai = 0
foreach ($a in $asms) {
    if (Test-Stop) { break }
    $ai++; $tp = Join-Path $trailDir ("asm_$ai.txt"); $tp = New-Trail @($a) $tp
    $r = Invoke-CreoTrail $tp $AsmTimeoutSec ("assembly $ai/$($asms.Count): $a") 3
    if ($r -eq 'stopped') { break }
    if ($r -eq 'stalled') { break }
}

# ---- self-heal: re-capture missing / duplicate images as single sessions ----
# A model is "bad" if it's missing ANY of its three views, or if its primary
# (_01) image duplicates another model's (the stale-display symptom after long sessions).
function Get-Bad {
    $png = Get-ChildItem $repo -Filter '*_01.png' -ErrorAction SilentlyContinue
    $map = @{}
    foreach ($f in $png) { $map[($f.BaseName -replace '_01$','')] = (Get-FileHash $f.FullName -Algorithm MD5).Hash }
    $want = @(($parts + $asms) | ForEach-Object { $_ -replace '\.(prt|asm)$','' })
    $bad = New-Object System.Collections.Generic.List[string]
    foreach ($w in $want) { if (-not (Test-AllViews $w)) { $bad.Add($w) } }
    $dupH = $map.Values | Group-Object | Where-Object { $_.Count -gt 1 } | ForEach-Object { $_.Name }
    foreach ($k in $map.Keys) { if (($dupH -contains $map[$k]) -and -not $bad.Contains($k)) { $bad.Add($k) } }
    return $bad
}
# Disabled by default (see -SelfHeal). Any missing views are still reported below.
$bad = if ($SelfHeal -and -not (Test-Stop)) { Get-Bad } else { @() }
if ($bad.Count -gt 0) {
    Write-Host ("self-heal: re-capturing {0} model(s): {1}" -f $bad.Count, ($bad -join ','))
    $fi = 0
    foreach ($b in $bad) {
        if (Test-Stop) { break }
        $fi++
        $fname = ($all | Where-Object { ($_ -replace '\.(prt|asm)$','') -eq $b } | Select-Object -First 1)
        if ($fname) { $tp = Join-Path $trailDir ("fix_$fi.txt"); $tp = New-Trail @($fname) $tp; $r = Invoke-CreoTrail $tp $AsmTimeoutSec ("fix: $fname") 3; if ($r -eq 'stopped' -or $r -eq 'stalled') { break } }
    }
}

# ---- final report ----
$png01 = @(Get-ChildItem $repo -Filter '*_01.png' -ErrorAction SilentlyContinue)
$png02 = @(Get-ChildItem $repo -Filter '*_02.png' -ErrorAction SilentlyContinue)
$png03 = @(Get-ChildItem $repo -Filter '*_03.png' -ErrorAction SilentlyContinue)
$uniq = ($png01 | ForEach-Object { (Get-FileHash $_.FullName -Algorithm MD5).Hash } | Sort-Object -Unique).Count
$want = @(($parts + $asms) | ForEach-Object { $_ -replace '\.(prt|asm)$','' })
$missing = @($want | Where-Object { -not (Test-AllViews $_) })
Write-Host ""
Write-Host "================ REPORT ================"
Write-Host ("Repo folder     : {0}" -f $repo)
Write-Host ("Images in repo  : {0}  (v1: {1}, v2: {2}, v3: {3})" -f ($png01.Count + $png02.Count + $png03.Count), $png01.Count, $png02.Count, $png03.Count)
Write-Host ("Unique view-1   : {0} / {1}" -f $uniq, $png01.Count)
Write-Host ("Requested now   : {0}" -f $want.Count)
if ($missing.Count) { Write-Host ("MISSING (a view): {0}" -f ($missing -join ',')) } else { Write-Host "MISSING         : none" }
if ($SkipModels.Count) { Write-Host ("Skipped (manual): {0}" -f ($SkipModels -join ',')) }
if (Test-Stop) { Write-Host ""; Write-Host "*** INDEXING STOPPED BY REQUEST (partial index above) ***" }

# clear the stop sentinel so the next run starts clean
Remove-Item -LiteralPath $StopFile -Force -ErrorAction SilentlyContinue

Remove-WorkArea
try { [KeepAwake]::Off() } catch { }

# release the hidden desktop (Windows also reclaims it when this process exits)
[HiddenDesk]::Close()

if ($script:failReason) {
    Write-Host ""
    Write-Host ("FAILED: {0}" -f $script:failReason)
    exit 3
}
