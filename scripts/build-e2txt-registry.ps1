param([string]$OutputDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri/resources/eagent-tools/e2txt'), [switch]$Test)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$objects = Join-Path $repo '.tmp/e2txt-registry-build'
New-Item -ItemType Directory -Force $objects, $OutputDirectory | Out-Null
$source = Join-Path $PSScriptRoot 'e2txt-registry.c'
$dll = Join-Path ([System.IO.Path]::GetFullPath($OutputDirectory)) 'e2txtreg.dll'
$obj = Join-Path $objects 'e2txtreg.obj'
$lib = Join-Path $objects 'e2txtreg.lib'
$vs = 'C:/Program Files/Microsoft Visual Studio/18/Community/VC/Auxiliary/Build/vcvars32.bat'
if (!(Test-Path -LiteralPath $vs)) { throw "vcvars32.bat not found: $vs" }
$command = "call `"$vs`" && cl /nologo /O2 /MT /W4 /LD /TC `"$source`" /Fo`"$obj`" /Fe`"$dll`" /link advapi32.lib /IMPLIB:`"$lib`""
cmd.exe /d /s /c $command
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $dll)) { throw 'e2txt registry binding build failed' }
Write-Output "Built x86 e2txt library-root binding: $dll"
if ($Test) {
  $testSource = Join-Path $PSScriptRoot 'test-e2txt-registry.c'
  $testExe = Join-Path $objects 'test-e2txt-registry.exe'
  $testObj = Join-Path $objects 'test-e2txt-registry.obj'
  $testCommand = "call `"$vs`" && cl /nologo /O2 /MT /W4 /TC `"$testSource`" /Fo`"$testObj`" /Fe`"$testExe`" /link advapi32.lib"
  cmd.exe /d /s /c $testCommand
  if ($LASTEXITCODE -ne 0) { throw 'e2txt binding test build failed' }
  & $testExe $dll
  if ($LASTEXITCODE -ne 0) { throw 'e2txt binding contract failed' }
}
