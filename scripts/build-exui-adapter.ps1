param([string]$OutputDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri/resources/eagent-tools/support-library'))
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$work = Join-Path $repo '.tmp/exui-adapter-build'
New-Item -ItemType Directory -Force $work, $OutputDirectory | Out-Null
$original = Join-Path $work 'ExuiKrnln_static.lib'
$archive = [System.IO.Compression.ZipFile]::OpenRead((Join-Path $repo 'src-tauri/resources/eagent-tools/eroot/e.zip'))
try {
  $entry = $archive.GetEntry('static_lib/ExuiKrnln_static.lib')
  if (!$entry) { throw 'Bundled EXUI static adapter is missing' }
  $inputStream = $entry.Open(); $outputStream = [System.IO.File]::Create($original)
  try { $inputStream.CopyTo($outputStream) } finally { $inputStream.Dispose(); $outputStream.Dispose() }
} finally { $archive.Dispose() }
if ((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash -ne '7AB0D67B961740A88440878D184D84ED9354F34A99592C9BF8143BF0C51E47E5') { throw 'Unverified EXUI static adapter version' }
$vs = 'C:/Program Files/Microsoft Visual Studio/18/Community/VC/Auxiliary/Build/vcvars32.bat'
if (!(Test-Path -LiteralPath $vs)) { throw "vcvars32.bat not found: $vs" }
$symbols = cmd.exe /d /s /c "call `"$vs`" && dumpbin /nologo /linkermember:1 `"$original`""
if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect EXUI static interfaces' }
$interfaces = [regex]::Matches(($symbols -join "`n"), '_exuikrnln_GetInterface_([A-Za-z0-9_]+)@4') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
if ($interfaces.Count -lt 6) { throw 'EXUI interface symbol table is incomplete' }
$source = Join-Path $work 'interfaces.c'
$lines = @('// The compiler prefixes component entrypoints with the FNE file stem.', '#define FORWARD(name) extern void* __stdcall exuikrnln_GetInterface_##name(void*); void* __stdcall eaicoding_exuikrnln_20240921_GetInterface_##name(void *p) { return exuikrnln_GetInterface_##name(p); }')
$lines += $interfaces | ForEach-Object { 'FORWARD(' + $_ + ')' }
[System.IO.File]::WriteAllLines($source, $lines)
$obj = Join-Path $work 'interfaces.obj'
$library = Join-Path ([System.IO.Path]::GetFullPath($OutputDirectory)) 'exui-20240921_static.lib'
$command = "call `"$vs`" && cl /nologo /c /O2 /GS- /Zl /Brepro /TC `"$source`" /Fo`"$obj`" && lib /nologo /Brepro /OUT:`"$library`" `"$original`" `"$obj`""
cmd.exe /d /s /c $command
if ($LASTEXITCODE -ne 0) { throw 'EXUI static interface adapter build failed' }
Get-FileHash -LiteralPath $library -Algorithm SHA256 | Select-Object Path,Hash | ConvertTo-Json -Compress
