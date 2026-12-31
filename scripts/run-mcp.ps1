# Native Windows launcher for android-mcp; requires only PowerShell and Node.
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $Root '.toolchain\env.ps1'
if (Test-Path $EnvFile) { . $EnvFile }
Set-Location $Root

$NodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
$NodePath = if ($NodeCommand) { $NodeCommand.Source } else { $null }
if (-not $NodePath) {
  $candidates = @()
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
  if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) { $NodePath = $candidate; break }
  }
}
if (-not $NodePath) {
  [Console]::Error.WriteLine('node not found on PATH or in Program Files; install Node >= 20 (https://nodejs.org)')
  exit 1
}

$BuildState = Join-Path $Root 'scripts\build-state.mjs'
if (Test-Path $BuildState) {
  & $NodePath $BuildState --require-current --quiet
  if ($LASTEXITCODE -ne 0) {
    [Console]::Error.WriteLine("Refusing to start: rebuild with 'npm run build'.")
    exit 1
  }
}
& $NodePath (Join-Path $Root 'dist\index.js')
exit $LASTEXITCODE
