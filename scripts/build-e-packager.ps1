[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$SourceDirectory,
    [string]$OutputDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri/resources/eagent-tools/e-packager')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$bundleRoot = Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri/resources/eagent-tools/e-packager'
$manifestPath = Join-Path $bundleRoot 'manifest.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$sourceRoot = (Resolve-Path -LiteralPath $SourceDirectory).Path
$projectPath = Join-Path $sourceRoot 'e-packager.vcxproj'
if (-not (Test-Path -LiteralPath $projectPath -PathType Leaf)) { throw 'SourceDirectory must point to the patched e-packager checkout.' }

# Text checks tolerate Git checkout line endings; executable checks use exact bytes.
function Get-TextSha256([string]$Path) {
    $text = [System.IO.File]::ReadAllText($Path).Replace("`r`n", "`n")
    $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Test-SourceSnapshot {
    $commit = & git -C $sourceRoot rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $commit -ne $manifest.upstream.commit) { throw 'Source checkout is not at the pinned upstream commit.' }
    $changedPaths = @(& git -C $sourceRoot -c core.quotepath=false diff --name-only HEAD)
    if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the source checkout diff.' }
    $expectedPaths = @($manifest.sources | ForEach-Object { $_.path })
    foreach ($changedPath in $changedPaths) {
        if ($changedPath -and $changedPath -notin $expectedPaths) { throw "Unexpected source modification: $changedPath" }
    }
    foreach ($sourceEntry in $manifest.sources) {
        $sourcePath = Join-Path $sourceRoot $sourceEntry.path
        if ((Get-TextSha256 $sourcePath) -ne $sourceEntry.sha256LfUtf8) { throw "Source patch mismatch: $($sourceEntry.path). Apply the bundled patch first." }
    }
    if ((Get-TextSha256 (Join-Path $sourceRoot 'LICENSE')) -ne $manifest.license.sha256LfUtf8) { throw 'Upstream license mismatch.' }
}

$patchPath = Join-Path $bundleRoot $manifest.patch.file
if ((Get-TextSha256 $patchPath) -ne $manifest.patch.sha256LfUtf8) { throw 'Bundled source patch checksum mismatch.' }
Test-SourceSnapshot
$vswherePath = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswherePath -PathType Leaf)) { throw 'Install Visual Studio with Desktop development with C++ (vswhere was not found).' }
$msbuildPaths = @(& $vswherePath -latest -products '*' -requires Microsoft.Component.MSBuild Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find 'MSBuild/**/Bin/MSBuild.exe')
if ($LASTEXITCODE -ne 0 -or $msbuildPaths.Count -eq 0) { throw 'MSBuild with the C++ toolchain was not found by vswhere.' }
$msbuildPath = $msbuildPaths[0]
$msbuildVersion = @(& $msbuildPath -nologo -version)[-1]
if ($LASTEXITCODE -ne 0) { throw 'Could not determine the MSBuild version.' }
$builtArchitectures = @()
foreach ($buildPlatform in @('Win32', 'x64')) {
    Write-Output "Building e-packager Release|$buildPlatform with $msbuildPath"
    & $msbuildPath $projectPath /t:Rebuild "/p:Configuration=Release;Platform=$buildPlatform" "/p:SolutionDir=$sourceRoot\" /m /nologo /verbosity:minimal
    if ($LASTEXITCODE -ne 0) { throw "e-packager Release|$buildPlatform build failed: $LASTEXITCODE" }
    $builtPath = Join-Path $sourceRoot "bin/$buildPlatform/Release/e-packager.exe"
    if (-not (Test-Path -LiteralPath $builtPath -PathType Leaf)) { throw "Build output missing: $builtPath" }
    $builtArchitectures += [ordered]@{ platform = $buildPlatform; sha256 = (Get-FileHash -LiteralPath $builtPath -Algorithm SHA256).Hash.ToLowerInvariant() }
}
Test-SourceSnapshot
$win32Path = Join-Path $sourceRoot 'bin/Win32/Release/e-packager.exe'
$peBytes = [System.IO.File]::ReadAllBytes($win32Path)
if ($peBytes.Length -lt 64 -or $peBytes[0] -ne 0x4D -or $peBytes[1] -ne 0x5A) { throw 'Build output is not a PE executable.' }
$peOffset = [System.BitConverter]::ToInt32($peBytes, 0x3C)
if ($peOffset -lt 0 -or $peOffset + 6 -gt $peBytes.Length -or [System.BitConverter]::ToUInt32($peBytes, $peOffset) -ne 0x4550 -or [System.BitConverter]::ToUInt16($peBytes, $peOffset + 4) -ne 0x14C) { throw 'Only the Win32 (x86) backend may be bundled.' }
$destinationRoot = [System.IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $destinationRoot | Out-Null
$destinationExe = Join-Path $destinationRoot 'e-packager.exe'
$buildHash = (Get-FileHash -LiteralPath $win32Path -Algorithm SHA256).Hash.ToLowerInvariant()
Copy-Item -LiteralPath $win32Path -Destination $destinationExe -Force
if ((Get-FileHash -LiteralPath $destinationExe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $buildHash) { throw 'Copied executable checksum mismatch.' }
Copy-Item -LiteralPath (Join-Path $sourceRoot 'LICENSE') -Destination (Join-Path $destinationRoot 'LICENSE') -Force
if ((Get-TextSha256 (Join-Path $destinationRoot 'LICENSE')) -ne $manifest.license.sha256LfUtf8) { throw 'Copied license checksum mismatch.' }
if ([System.IO.Path]::GetFullPath($bundleRoot) -ne $destinationRoot) { Copy-Item -LiteralPath $patchPath -Destination (Join-Path $destinationRoot $manifest.patch.file) -Force }
if ((Get-TextSha256 (Join-Path $destinationRoot $manifest.patch.file)) -ne $manifest.patch.sha256LfUtf8) { throw 'Copied patch checksum mismatch.' }
$manifest.binary.sha256 = $buildHash
$manifest.binary.bytes = (Get-Item -LiteralPath $destinationExe).Length
$manifest.build.msbuildVersion = $msbuildVersion
$manifest.build.builtAtUtc = [DateTime]::UtcNow.ToString('o')
$manifest.build.architectures = $builtArchitectures
$manifest.build.target = 'Rebuild'
$json = $manifest | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText((Join-Path $destinationRoot 'manifest.json'), $json + "`n", [System.Text.UTF8Encoding]::new($false))
Write-Output "Bundled Win32 e-packager: $destinationExe"
Write-Output "SHA256: $buildHash"
