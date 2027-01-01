param(
  [string]$OutputDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri\resources\eagent-tools\support-library')
 )
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$source = Join-Path $repo 'scripts\support-library-probe.c'
$out = [System.IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $out | Out-Null
$obj = Join-Path $out 'support-library-probe.obj'
$exe = Join-Path $out 'support-library-probe.exe'
$vs = 'C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars32.bat'
if (!(Test-Path -LiteralPath $vs)) { throw "vcvars32.bat not found: $vs" }
$cmd = "call `"$vs`" && cl /nologo /O2 /MT /W4 /EHsc /TC `"$source`" /Fo`"$obj`" /Fe`"$exe`" /link /SUBSYSTEM:CONSOLE"
cmd.exe /d /s /c $cmd
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $exe)) { throw 'support-library-probe build failed' }
Remove-Item -Force -ErrorAction SilentlyContinue $obj
Write-Output ("Built x86 metadata helper: $exe")