param([Parameter(Mandatory)][string]$Source,[Parameter(Mandatory)][string]$Compiler,[Parameter(Mandatory)][string]$Output)
$ErrorActionPreference = 'Stop'
$base = '174034b3dcf43009bb330314dacabb588c018da8'
$head = '9b8b817ae0795676122f4f957e6e75ea89fd0c44'
$source = (Resolve-Path -LiteralPath $Source).Path
$deploy = Join-Path $Source 'bundled/deploy'
foreach ($stamp in 'api/dist/.build-commit','web/.next/.build-commit') {
  if ((Get-Content -Raw -LiteralPath (Join-Path $deploy $stamp)).Trim() -ne $base) { throw "Wrong freeze: $stamp" }
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
New-Item -ItemType Directory -Path $Output | Out-Null
$targets = [ordered]@{
 'deploy-dependencies'="$deploy/dependencies"; 'deploy-api'="$deploy/api"; 'deploy-web'="$deploy/web"
 'deploy-mcp-server'="$deploy/mcp-server"; 'electron'="$Source/desktop-dist/win-unpacked"; 'node'="$Source/bundled/node"
}
foreach ($variant in 'baseline','pr') {
  $control = $variant -eq 'baseline'
  $revision = if ($control) {$base} else {$head}
  $suffix = if ($control) {'.tar.gz'} else {'.tar'}
  $version = if ($control) {'1.14.0.1'} else {'1.14.0.2'}
  $root = Join-Path $Output $variant
  $zip = "$root.zip"
  git -C $Source archive --format=zip --output=$zip $revision -- LICENSE desktop cat-template.json pnpm-workspace.yaml package.json cat-cafe-skills docs scripts assets guides .claude/hooks
  if ($LASTEXITCODE) {throw 'git archive'}
  [IO.Compression.ZipFile]::ExtractToDirectory($zip,$root)
  $archives = "$root/bundled/archives"
  New-Item -ItemType Directory -Path $archives | Out-Null
  Copy-Item -Recurse -LiteralPath "$Source/bundled/redis" -Destination "$root/bundled/redis"
  $env:RUNTIME_ARCHIVE_GZIP_LEVEL = if ($control) {'9'} else {$null}
  $timer = [Diagnostics.Stopwatch]::StartNew()
  foreach ($name in $targets.Keys) {
    $file = "$archives/$name$suffix"
    if ($name -eq 'node') {
      $flags = if ($control) {'-czf'} else {'-cf'}
      & "$env:SystemRoot/System32/tar.exe" $flags $file -C $targets[$name] .
      if ($LASTEXITCODE) {throw 'node archive'}
    } else {
      node "$root/desktop/scripts/create-runtime-archive.mjs" $targets[$name] $file
      if ($LASTEXITCODE) {throw $name}
    }
    $entries = @(& "$env:SystemRoot/System32/tar.exe" -tf $file)
    if ($LASTEXITCODE -or !$entries.Count) {throw "invalid $file"}
    if ($name -eq 'deploy-api') {
      foreach ($entry in 'dist/index.desktop.js','dist/agent-hooks/index.desktop.js','dist/.startup-read-ahead.json','dist/scripts/agy-account-login.js','dist/scripts/kimi-account-login.js','dist/native/ClowderJobInterop.dll') {
        if ($entries -notcontains $entry -and $entries -notcontains "./$entry") {throw "missing $entry"}
      }
    }
  }
  node "$root/desktop/scripts/verify-runtime-archives.mjs" $root
  if ($LASTEXITCODE) {throw 'archive verification'}
  $archiveMs = $timer.ElapsedMilliseconds
  & $Compiler /Q "/DMyAppVersion=$version" "$root/desktop/installer/cat-cafe.iss"
  if ($LASTEXITCODE) {throw 'ISCC'}
  $timer.Stop()
  $setup = "$root/dist/ClowderAI-Setup-$version.exe"
  node "$root/desktop/scripts/installer-integrity.mjs" $setup --check --json
  if ($LASTEXITCODE) {throw 'integrity'}
  $record = [ordered]@{variant=$variant;revision=$revision;freeze=$base;archiveMs=$archiveMs;isccMs=($timer.ElapsedMilliseconds-$archiveMs);packagingMs=$timer.ElapsedMilliseconds;bytes=(Get-Item $setup).Length;sha256=(Get-FileHash $setup).Hash}
  $record | ConvertTo-Json | Tee-Object -FilePath "$Output/$variant.json"
}
node "$PSScriptRoot/compare.cjs" $Output
if ($LASTEXITCODE) {throw 'payload parity'}
