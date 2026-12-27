# ISSUE-148: PowerShell-only bootstrap. Uses the pinned Node release so a
# clean Windows machine needs no Git Bash, WSL2 or preinstalled Node.
param(
  # Public CLI stays `-Profile` via alias; the parameter must not be named
  # $Profile because that is a PowerShell automatic variable (PSScriptAnalyzer
  # PSAvoidAssignmentToAutomaticVariable), and $PROFILE is never read here.
  [Alias('Profile')]
  [string]$ProfileName = 'core',
  [string]$Capabilities = '',
  [switch]$DryRun,
  [switch]$Yes,
  [Parameter(ValueFromRemainingArguments = $true)] [string[]]$Rest = @()
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.Platform -and $PSVersionTable.Platform -ne 'Win32NT') {
  throw "unsupported operating system: $($PSVersionTable.OS) (install.ps1 supports Windows only; use scripts/install.sh on Linux/macOS)"
}
$Root = Split-Path -Parent $PSScriptRoot
$Pins = @{}
Get-Content (Join-Path $Root 'versions.env') | ForEach-Object {
  if ($_ -match '^\s*([A-Z][A-Z0-9_]*)=(.*)$') { $Pins[$Matches[1]] = $Matches[2].Trim() }
}
$NodeVersion = $Pins['NODE_VERSION']
if (-not $NodeVersion) { throw 'NODE_VERSION missing from versions.env' }

$ArchName = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
$NodeArch = switch ($ArchName) {
  'X64' { 'x64' }
  'Arm64' { 'arm64' }
  default { throw "unsupported architecture: $ArchName (supported: x64, arm64)" }
}
$NodeExe = 'node'
$cmd = Get-Command node -ErrorAction SilentlyContinue
if ($cmd -and [int]((& node --version) -replace '^v' -split '\.')[0] -ge [int]$Pins['NODE_MAJOR']) {
  $NodeExe = $cmd.Source
} else {
  $Install = Join-Path $Root '.toolchain/node'
  $Cache = Join-Path $Root '.toolchain/.install-cache'
  $NodeDir = "node-v$NodeVersion-win-$NodeArch"
  $NodeHome = Join-Path $Install $NodeDir
  if (-not (Test-Path (Join-Path $NodeHome 'node.exe'))) {
    New-Item -ItemType Directory -Force -Path $Cache | Out-Null
    $ZipName = "$NodeDir.zip"
    $Zip = Join-Path $Cache $ZipName
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NodeVersion/$ZipName" -OutFile $Zip
    $Sha = (Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NodeVersion/SHASUMS256.txt").Content |
      Select-String $ZipName | ForEach-Object { ($_ -split '\s+')[0] }
    $Actual = (Get-FileHash -Algorithm SHA256 $Zip).Hash.ToLowerInvariant()
    if ($Sha -ne $Actual) { Remove-Item $Zip -Force; throw "Node checksum mismatch: $Actual" }
    if (Test-Path $Install) { Remove-Item -Recurse -Force $Install }
    New-Item -ItemType Directory -Force -Path $Install | Out-Null
    tar.exe -xf $Zip -C $Install
    if ($LASTEXITCODE -ne 0) { throw "failed to extract Node.js archive" }
    Remove-Item $Zip -Force
  }
  $NodeExe = Join-Path $NodeHome 'node.exe'
  $env:PATH = "$NodeHome;$env:PATH"
}
$NodeArgs = @((Join-Path $Root 'scripts/install.mjs'), '--profile', $ProfileName)
if ($Capabilities) { $NodeArgs += @('--capabilities', $Capabilities) }
if ($DryRun) { $NodeArgs += '--dry-run' }
if ($Yes) { $NodeArgs += '--yes' }
$NodeArgs += $Rest
& $NodeExe @NodeArgs
exit $LASTEXITCODE
