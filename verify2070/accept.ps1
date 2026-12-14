param([ValidateSet('fresh','upgrade')][string]$Case='fresh',[string]$Evidence='C:\Results',[switch]$CheckOnly)
$ErrorActionPreference='Stop'
$pkg=@{}
foreach($variant in 'baseline','pr'){
  $meta=Get-Content -LiteralPath "$PSScriptRoot\$variant.json" -Raw | ConvertFrom-Json
  $files=@(Get-ChildItem -LiteralPath "$PSScriptRoot\$variant\dist" -Filter 'ClowderAI-Setup-*.exe' -File)
  if($files.Count -ne 1 -or $files[0].Length -ne $meta.bytes -or (Get-FileHash $files[0].FullName).Hash -ne $meta.sha256){throw "Invalid $variant Setup"}
  $pkg[$variant]=$files[0]
  Write-Host "$variant SHA-256 OK $($meta.sha256)"
}
Add-Type -Path "$PSScriptRoot\Wizard.cs"
if($CheckOnly){return}
$hosted=($env:GITHUB_ACTIONS -eq 'true' -and $env:GITHUB_REPOSITORY -eq 'EdgarR1170/clowder-ai' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted')
$sandbox=($env:USERNAME -eq 'WDAGUtilityAccount' -and $PSScriptRoot -eq 'C:\Candidates')
if(!$hosted -and !$sandbox){throw 'Run only inside the supplied Windows Sandbox or the fork hosted runner.'}
if(!([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Administrator required inside disposable guest.'}
$run=[guid]::NewGuid().ToString('N')
$out=Join-Path $Evidence "$Case-$run"
New-Item -ItemType Directory -Path $out | Out-Null
$work="C:\Verify2070-$run"
New-Item -ItemType Directory -Path $work | Out-Null
$state="$work\state"
$exeName='desktop-dist\Clowder AI.exe'
$env:CAT_CAFE_DESKTOP_INSTANCE_ROOT=$state
$env:FRONTEND_PORT='35471'
$env:API_SERVER_PORT='35472'
$env:REDIS_PORT='36471'
$env:Path="$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
function Log-Step([string]$Message){
  $line="[$([DateTime]::UtcNow.ToString('o'))] $Message"
  $line | Out-Host
  Add-Content -LiteralPath "$out\check.txt" -Value $line -Encoding UTF8
}
function Assert-EmptyGuest {
  if(Get-Process 'Clowder AI' -ErrorAction SilentlyContinue){throw 'Existing app'}
  foreach($key in 'HKLM:\SOFTWARE','HKCU:\SOFTWARE','HKLM:\SOFTWARE\WOW6432Node'){
    if(Test-Path -LiteralPath "$key\Microsoft\Windows\CurrentVersion\Uninstall\{A1B2C3D4-E5F6-7890-ABCD-EF1234567890}_is1"){throw 'Existing install'}
  }
  if(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -In 35471,35472,36471){throw 'Occupied test port'}
}
function New-ScratchVolume {
  $disk="$work\scratch.vhdx"
  if((Test-Path $disk) -or (Get-PSDrive R -ErrorAction SilentlyContinue)){throw 'Scratch path or letter occupied'}
  if([IO.DriveInfo]::new('C').AvailableFreeSpace -lt 6GB){throw 'Insufficient guest storage'}
  # DiskPart runs in a new process with no selected disk. No existing disk is selected.
  @("create vdisk file=""$disk"" maximum=3584 type=expandable","select vdisk file=""$disk""","attach vdisk","create partition primary","format fs=ntfs quick label=AB2070","assign letter=R","exit") | Set-Content "$work\create.txt" -Encoding ASCII
  & "$env:WINDIR\System32\diskpart.exe" /s "$work\create.txt" | Out-File "$out\volume.txt"
  if($LASTEXITCODE -ne 0){throw 'Cannot create disposable VHDX. See volume.txt'}
  $v=[IO.DriveInfo]::new('R')
  if($v.VolumeLabel -ne 'AB2070' -or $v.TotalSize -gt 3584MB -or $v.TotalSize -lt 3GB){throw 'Unexpected scratch volume'}
  return $v
}
function Test-Launch([string]$Stage,[bool]$Auto){
  $exe=Join-Path $app $exeName
  $file="$state\data\logs\startup-state.json"
  if(!$Auto){$proc=Start-Process -FilePath $exe -WorkingDirectory $app -PassThru -WindowStyle Hidden}
  $end=(Get-Date).AddMinutes(5)
  while((Get-Date) -lt $end){
    Start-Sleep -Seconds 2
    if(!(Test-Path $file)){continue}
    $s=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    if($s.startedAt -lt $script:stageStart){continue}
    if($s.phase -eq 'failed'){throw "$Stage startup failure"}
    if($s.phase -ne 'ready'){continue}
    $owner=Get-Process -Id $s.pid -ErrorAction Stop
    if($owner.Path -ne $exe){throw 'Unexpected application process'}
    $listen=@(Get-NetTCPConnection -LocalPort 35472 -State Listen -ErrorAction SilentlyContinue)
    if(!$listen.Count){continue}
    foreach($l in $listen){
      $path=(Get-Process -Id $l.OwningProcess).Path
      if(!$path -or !$path.StartsWith("$app\",[StringComparison]::OrdinalIgnoreCase)){throw 'Unexpected API owner'}
    }
    $health=Invoke-RestMethod 'http://127.0.0.1:35472/health' -TimeoutSec 5
    if($health.callbackAuth.backend -ne 'redis' -or $health.callbackAuth.durability -ne 'durable'){throw 'API did not use durable Redis'}
    Log-Step "$Stage ready after $($s.elapsedMs)ms, pid=$($s.pid), health=redis/durable"
    $s | Select-Object pid,phase,startedAt,updatedAt,elapsedMs | ConvertTo-Json | Set-Content "$out\$Stage-ready.json"
    if($Stage -eq 'baseline'){
      $q=Start-Process -FilePath $exe -ArgumentList '--quit-owned-installation' -WorkingDirectory $app -PassThru -WindowStyle Hidden
      if(!$q.WaitForExit(45000) -or !$owner.WaitForExit(45000)){throw 'App did not exit cleanly'}
    }
    return
  }
  throw "$Stage did not reach ready"
}
function Install-Package([string]$Stage){
  $interactive=$Stage -eq 'upgrade'
  $variant=if($Stage -eq 'baseline'){'baseline'}else{'pr'}
  $setup=$pkg[$variant]
  $localSetup=Join-Path $work $setup.Name
  Copy-Item -LiteralPath $setup.FullName -Destination $localSetup
  if((Get-FileHash $localSetup).Hash -ne (Get-FileHash $setup.FullName).Hash){throw 'Guest copy mismatch'}
  $log="$work\$Stage.log"
  $params=@('/SP-','/NORESTART','/NOICONS','/LANG=english',"/LOG=$log","/DesktopInstanceRoot=$state",'/FrontendPort=35471','/ApiPort=35472','/RedisPort=36471')
  if(!$interactive){$params+=@('/VERYSILENT','/SUPPRESSMSGBOXES','/NoAutoStart=1',"/DIR=$app")}
  $script:stageStart=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  Log-Step "$Stage $($setup.Name) $((Get-FileHash $setup.FullName).Hash)"
  $p=Start-Process -FilePath $localSetup -ArgumentList $params -PassThru -WindowStyle Hidden
  $deadline=(Get-Date).AddMinutes(16)
  $warning=$false
  $ready=$false
  $minFree=$volume.AvailableFreeSpace
  try{
    while(!$p.HasExited){
      if((Get-Date) -gt $deadline){throw "$Stage timeout"}
      $minFree=[Math]::Min($minFree,$volume.AvailableFreeSpace)
      if($interactive){
        $child=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id)" | Where-Object Name -Like '*.tmp' | Select-Object -First 1
        if($child){
          $event=[Wizard2070]::Step($child.ProcessId)
          if($event){
            Add-Content "$out\wizard.txt" $event -Encoding UTF8
            if($event.StartsWith('Yes |')){$warning=$true;Log-Step "Disk warning $event"}
            if($event.StartsWith('Install |') -and $event.Contains('in place') -and $event.Contains($app)){$ready=$true;Log-Step 'Ready showed previous path and in-place upgrade'}
          }
        }
      }
      Start-Sleep -Milliseconds 550
    }
    $p.WaitForExit()
    Log-Step "$Stage exit=$($p.ExitCode) observedMinFree=$minFree durationMs=$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()-$script:stageStart)"
    if($p.ExitCode -ne 0){throw "$Stage failed"}
    $text=Get-Content -LiteralPath $log -Raw
    if($interactive){
      if(!$ready){throw 'No confirmed in-place upgrade'}
      $warning=$warning -or $text.Contains('Setup requires at least')
      Log-Step "Disk warning observed=$warning"
    }
    $ok=[regex]::Matches($text,'Runtime extraction ([\w-]+\.tar(?:\.gz)?): exit=0, started=1')
    if($ok.Count -ne 6){throw 'Did not verify all six extractions'}
    if([IO.Directory]::Exists("$app\bundled\archives") -and @(Get-ChildItem -LiteralPath "$app\bundled\archives" -Force).Count){throw 'Archive residue'}
    $cfg=Get-Content "$app\.cat-cafe\desktop-config.json" -Raw | ConvertFrom-Json
    $expected=$setup.BaseName.Replace('ClowderAI-Setup-','')
    if($cfg.version -ne $expected -or $cfg.installType -ne 'installer'){throw 'Unexpected installed version'}
    Log-Step "$Stage $expected confirmed, 6 extractions OK, no archive residue"
  }finally{
    if(Test-Path $log){Copy-Item -LiteralPath $log -Destination "$out\$Stage.log"}
  }
  Test-Launch $Stage $interactive
}
try{
  Assert-EmptyGuest
  if($Case -eq 'fresh'){
    $volume=[IO.DriveInfo]::new('C')
    $app="$work\ClowderAI"
    Install-Package fresh
  }else{
    $volume=New-ScratchVolume
    $app='R:\ClowderAI'
    Install-Package baseline
    $marker=(Get-FileHash "$app\desktop-instance.json").Hash
    $filler=$volume.AvailableFreeSpace-768MB
    if($filler -le 0){throw 'Insufficient space for controlled test'}
    $f=[IO.File]::Open('R:\reserve.bin',[IO.FileMode]::CreateNew)
    try{$f.SetLength($filler)}finally{$f.Dispose()}
    $free=$volume.AvailableFreeSpace
    if($free -gt 780MB -or $free -lt 750MB){throw "Free-space check failed: $free"}
    Log-Step "Before upgrade target volume has $free bytes free"
    Install-Package upgrade
    if($marker -ne (Get-FileHash "$app\desktop-instance.json").Hash){throw 'Instance marker changed'}
    Log-Step 'Instance marker SHA-256 preserved'
  }
  Log-Step "PASS $Case"
}catch{
  Log-Step "FAIL $Case $($_.Exception.Message) line $($_.InvocationInfo.ScriptLineNumber)"
  throw
}
