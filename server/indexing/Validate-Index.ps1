<#
.SYNOPSIS
    Validate that every part/assembly in a Creo folder has at least one
    screenshot in its 00_INDEX_SCREENSHOTS folder.

.DESCRIPTION
    Mirrors the model-enumeration used by Index-CreoParts.ps1: finds every
    versioned .prt / .asm file, strips the version and extension to get the
    part number, and checks that a "<partnumber>_0N.png" exists in the repo.
    Reports covered / missing counts (and any orphan screenshots), and exits
    with code 1 if anything is missing (0 if fully covered) so it can be used
    in a pipeline.

.PARAMETER TargetFolder
    Folder containing the Creo .prt / .asm files.

.PARAMETER RepoName
    Screenshot subfolder inside TargetFolder. Default "00_INDEX_SCREENSHOTS".

.PARAMETER OutputFolder
    Explicit absolute screenshot folder (wins over RepoName), matching the
    indexing script's -OutputFolder.

.PARAMETER SkipModels
    Part numbers to ignore (same default as the indexing script's skip list).

.EXAMPLE
    .\Validate-Index.ps1 -TargetFolder "C:\path\to\assembly_folder"
#>
param(
    [Parameter(Mandatory=$true)][string]$TargetFolder,
    [string]$RepoName = "00_INDEX_SCREENSHOTS",
    [string]$OutputFolder = "",
    [string[]]$SkipModels = @("1119950")
)

$ErrorActionPreference = "Stop"
$TargetFolder = (Resolve-Path $TargetFolder).Path
if ($OutputFolder) { $repo = $OutputFolder } else { $repo = Join-Path $TargetFolder $RepoName }

# ---- enumerate models (same rule as Index-CreoParts.ps1) ----
$models = Get-ChildItem $TargetFolder -File |
    Where-Object { $_.Name -match '\.(prt|asm)\.\d+$' } |
    ForEach-Object { $_.Name -replace '\.\d+$','' } |   # drop version -> 1234567.prt
    ForEach-Object { $_ -replace '\.(prt|asm)$','' } |  # drop extension -> 1234567
    Sort-Object -Unique
$parts = @($models | Where-Object { $_ -notin $SkipModels })

# ---- part numbers that already have a screenshot ----
$have = @()
if (Test-Path $repo) {
    $have = @(Get-ChildItem $repo -File -Filter '*_0?.png' -ErrorAction SilentlyContinue |
        ForEach-Object { $_.BaseName -replace '_\d{2}$','' } | Sort-Object -Unique)
}

$missing = @($parts | Where-Object { $_ -notin $have })
$orphans = @($have  | Where-Object { $_ -notin $parts -and $_ -notin $SkipModels })

# ---- report ----
Write-Host "=== Index Validation ==="
Write-Host ("Target  : {0}" -f $TargetFolder)
Write-Host ("Repo    : {0}" -f $repo)
if (-not (Test-Path $repo)) { Write-Host "NOTE    : screenshot folder does not exist yet." }
Write-Host ("Models  : {0}" -f $parts.Count)
Write-Host ("Covered : {0} / {1}" -f ($parts.Count - $missing.Count), $parts.Count)
if ($SkipModels.Count) { Write-Host ("Skipped : {0}" -f ($SkipModels -join ',')) }
if ($missing.Count) {
    Write-Host ("MISSING ({0}): {1}" -f $missing.Count, ($missing -join ','))
} else {
    Write-Host "MISSING : none - every part has at least one screenshot."
}
if ($orphans.Count) {
    Write-Host ("Orphans ({0}): screenshots with no matching model -> {1}" -f $orphans.Count, ($orphans -join ','))
}

if ($missing.Count -gt 0) { exit 1 } else { exit 0 }
