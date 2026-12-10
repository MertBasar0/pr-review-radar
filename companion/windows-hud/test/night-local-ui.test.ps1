# The job and timer exercise the same asynchronous dispatch path used by the WPF window.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
. (Join-Path $PSScriptRoot '../scripts/companion-workflow.ps1')
function Get-EffectiveLang {'tr'}
function Reload-LocalAuxState {}
function Update-HudView {}
function Show-WorkDocument($Title,$Text) {throw "$Title $Text"}
function Show-WorkResult($Result,$Title) {throw "$Title $($Result.message)"}

$HudRoot=[IO.Directory]::CreateDirectory((Join-Path ([IO.Path]::GetTempPath()) ('hud-night-local-'+[guid]::NewGuid()))).FullName
$program=Join-Path $HudRoot 'fixture.mjs'
try {
  [IO.File]::WriteAllText($program,'console.log(JSON.stringify({ok:true,argument:process.argv[2],lang:process.env.PR_REVIEW_RADAR_HUD_LANG}));')
  $s=@{repo='owner/repo';issueNumber=1}
  $signal=@{count=0;frame=[Windows.Threading.DispatcherFrame]::new()}
  $done={param($result)
    $signal.count++; $signal.result=$result; $signal.frame.Continue=$false
  }.GetNewClosure()
  Start-NightLocalCommand $s $program @('bir iki') $done
  Start-NightLocalCommand $s $program @('duplicate') $done
  if ($script:NightLocalJobs.Count -ne 1) {throw 'Duplicate launch was not suppressed'}
  $guard=[Windows.Threading.DispatcherTimer]::new()
  $guard.Interval=[timespan]::FromSeconds(12)
  $guard.Add_Tick({$guard.Stop(); $signal.frame.Continue=$false}.GetNewClosure())
  $guard.Start()
  [Windows.Threading.Dispatcher]::PushFrame($signal.frame)
  $guard.Stop()
  if ($signal.count -ne 1 -or $signal.result.argument -cne 'bir iki' -or $signal.result.lang -cne 'tr' -or $script:NightLocalJobs.Count -ne 0) {
    throw 'The local action did not return the original result exactly once'
  }
  Write-Host 'Night local WPF dispatch passed'
} finally {
  if (Test-Path -LiteralPath $program) { [IO.File]::Delete($program) }
  [IO.Directory]::Delete($HudRoot)
}
