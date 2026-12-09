param([string]$EasyLanguageRoot = (Join-Path (Split-Path -Parent $PSScriptRoot) '.tmp\yi-fixes\exui\eroot'))
$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'test-exui-toolchain.mjs') $EasyLanguageRoot
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
