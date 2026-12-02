<#
.SYNOPSIS
    Open a single part/assembly in Creo by part number.

.DESCRIPTION
    Finds the <PartNumber>.prt / .asm file in the assembly folder, generates a
    Creo trail that opens it, and launches Creo Parametric — leaving the session
    open for interactive work (unlike the indexing trail, it does not exit Creo
    or alter config.pro). Uses the same trail-open mechanism as Index-CreoParts.ps1.

.PARAMETER TargetFolder
    The assembly folder containing the Creo .prt / .asm files.

.PARAMETER PartNumber
    The part number to open (e.g. 1234567).

.PARAMETER CreoBin
    Path to the Creo launcher. Defaults to the standard Creo 9 location.

.EXAMPLE
    .\Open-CreoPart.ps1 -TargetFolder "C:\path\to\assembly" -PartNumber 1234567
#>
param(
    [Parameter(Mandatory=$true)][string]$TargetFolder,
    [Parameter(Mandatory=$true)][string]$PartNumber,
    [string]$CreoBin = "C:\Program Files\PTC\Creo 9.0.7.0\Parametric\bin\EngineerII.bat"
)

if (-not (Test-Path $TargetFolder)) {
    [Console]::Error.WriteLine("Assembly folder not found: $TargetFolder"); exit 2
}
$TargetFolder = (Resolve-Path $TargetFolder).Path
if (-not (Test-Path $CreoBin)) {
    [Console]::Error.WriteLine("Creo was not found at $CreoBin"); exit 3
}

# Find the versioned model file for this part number (e.g. 1234567.prt.3).
$candidate = Get-ChildItem $TargetFolder -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match ("^" + [regex]::Escape($PartNumber) + "\.(prt|asm)\.\d+$") } |
    Sort-Object Name | Select-Object -Last 1
if (-not $candidate) {
    [Console]::Error.WriteLine("No .prt or .asm file for part '$PartNumber' in the assembly folder."); exit 4
}
$modelName = $candidate.Name -replace '\.\d+$', ''   # version-less name Creo opens, e.g. 1234567.prt

# Trail that opens the model and then ends, so Creo stays open interactively.
$trailDir = Join-Path $env:TEMP "creo_open_trails"
New-Item -ItemType Directory -Force -Path $trailDir | Out-Null
$trailPath = Join-Path $trailDir ("open_" + $PartNumber + ".txt")

$block = @'
!trail file version No. 2020
!Open a model in Creo (leaves the session open for interactive work)
~ Command `ProCmdModelOpen`
~ Select `file_open` `Ph_list.Filelist` 1 `@@FILE@@`
~ Activate `file_open` `Ph_list.Filelist` 1 `@@FILE@@`
'@
[System.IO.File]::WriteAllText($trailPath, $block.Replace('@@FILE@@', $modelName), [System.Text.Encoding]::ASCII)

# Launch Creo with the trail (non-blocking; the session stays open).
Start-Process -FilePath $CreoBin -ArgumentList ('"' + $trailPath + '"') -WorkingDirectory $TargetFolder | Out-Null
Write-Host "Launching Creo to open $modelName"
exit 0
