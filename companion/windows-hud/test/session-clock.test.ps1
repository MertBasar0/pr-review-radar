# Run with pwsh -NoProfile -STA -File session-clock.test.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
. (Join-Path $PSScriptRoot '../scripts/companion-workflow.ps1')
. (Join-Path $PSScriptRoot '../scripts/companion-card.ps1')
. (Join-Path $PSScriptRoot '../scripts/robo-work.ps1')

function Assert-That($Condition, $Reason) { if (-not $Condition) { throw $Reason } }
function Get-EffectiveLang { $script:language }
function ConvertFrom-BrushHex { [Windows.Media.Brushes]::White }
function Set-StyledButton {}
function Update-HudView {}
function Add-SectionHeader($Label, $Color) { $script:sectionTitle = $Label }
function Read-JsonFileSafe($Path) {
  if (Test-Path -LiteralPath $Path) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json }
}
function Get-CardIssueNumbers($Panel) {
  foreach ($card in $Panel.Children) {
    $heading = $card.Child.Children[0].Text
    if ($heading -notmatch '#(\d+)') { throw "Missing issue number on card: $heading" }
    $Matches[1]
  }
}

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')
$HudRoot = Join-Path $tempRoot ('hud-session-clock-' + [guid]::NewGuid().ToString('N'))
$StateDir = Join-Path $HudRoot 'state'
$workDir = [IO.Directory]::CreateDirectory((Join-Path $StateDir 'robo-work')).FullName
$CardsStack = [Windows.Controls.StackPanel]::new()
$repo = 'sample/repo'
$requested = '2026-11-27T06:30:25-01:00'
$local = @{repo=$repo; issueNumber=603; requestedAt=$requested; startedAt='2026-11-27T10:05:00Z'}
$legacy = @{repo=$repo; issueNumber=601; startedAt='2026-11-27T09:00:00+03:00'}
$unknown = @{repo=$repo; issueNumber=600; startedAt='invalid'; updatedAt='2080-01-01T00:00:00Z'}
$robos = @(
  @{repo=$repo; issueNumber=604; createdAt='2026-11-27T12:00:00+03:00'},
  @{repo=$repo; issueNumber=602; createdAt='2026-11-27T07:00:15Z'}
)
try {
  foreach ($work in $robos) {
    $work | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $workDir "sample+repo+$($work.issueNumber).json")
  }
  $start = Get-HudWorkStart $local 'local'
  Assert-That ($start -eq [datetimeoffset]$requested) 'A delayed agent start eclipsed the user launch time'
  Assert-That ($null -eq (Get-HudWorkStart $unknown 'local')) 'An invalid start date acquired the update time'
  $tie = @(
    @{key='b'; start=$start}, @{key='unknown'; start=$null},
    @{key='a'; start=$start.ToOffset([timespan]::FromHours(3))}
  )
  Assert-That ((@(Sort-HudWorkRows $tie).key -join ',') -ceq 'a,b,unknown') 'Equal instants need a stable key order with unknowns last'

  $priorUnknown = $null
  foreach ($locale in 'tr','en') {
    $script:language = $locale
    $CardsStack.Children.Clear()
    Add-RoboWorkSection @{} @($unknown, $legacy, $local)
    $numbers = (Get-CardIssueNumbers $CardsStack) -join ','
    Assert-That ($numbers -ceq '604,603,602,601,600') "Wrong mixed card order in $locale ($numbers)"
    Assert-That ($script:sectionTitle.Contains('(5)')) 'The section count omitted local or Robo work'
    $expected = @($robos[0].createdAt, $requested, $robos[1].createdAt, $legacy.startedAt)
    $label = if ($locale -eq 'tr') { 'Açılış' } else { 'Opened' }
    for ($i = 0; $i -lt $expected.Count; $i++) {
      $instant = [datetimeoffset]$expected[$i]
      $formatted = Format-HudWorkStart $instant
      $clock = $instant.ToLocalTime()
      Assert-That ($formatted.Contains($label) -and $formatted.Contains('2026') -and $formatted.Contains($clock.ToString('HH:mm:ss')) -and $formatted.Contains($clock.ToString('zzz'))) "Missing localized opening date, time or offset in '$formatted'"
      $texts = $CardsStack.Children[$i].Child.Children.Text -join ' '
      Assert-That ($texts.Contains($formatted)) "Card #$(($numbers -split ',')[$i]) does not show '$formatted'"
    }
    $unknownLabel = Format-HudWorkStart $null
    Assert-That ($unknownLabel -and ($CardsStack.Children[4].Child.Children.Text -join ' ').Contains($unknownLabel)) 'Missing unknown-time label on legacy card'
    if ($priorUnknown) { Assert-That ($unknownLabel -cne $priorUnknown) 'Missing localization of unknown start time' }
    $priorUnknown = $unknownLabel
    # A poll or reply can update an older job while this list is open.
    $legacy.updatedAt = '2099-12-20T12:00:00Z'
    $robos[1].updatedAt = '2099-12-21T12:00:00Z'
    $robos[1] | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $workDir 'sample+repo+602.json')
  }
  $legacy.prNumber = 701
  $local.prNumber = 703
  $script:ActiveSessions = @($legacy,$local)
  $script:WatchState = @{archived=@(
    @{repo=$repo; kind='pr'; number=701; state='CLOSED'},
    @{repo=$repo; kind='pr'; number=703; state='MERGED'}
  )}
  $CardsStack.Children.Clear()
  foreach ($row in @($local,$legacy)) {
    $archived=$row.Clone(); $archived.kind='local'; $archived.reason='closed'
    $script:LifecycleItems[(Get-LifecycleKey 'local' $archived)]=$archived
  }
  $Palettes=@{test=@{}}; $script:CurrentTheme='test'
  $script:LifecycleArchiveWindow=[Windows.Window]::new()
  $script:LifecycleArchiveRows=[Windows.Controls.StackPanel]::new()
  $script:LifecycleArchiveSearch=[Windows.Controls.TextBox]::new()
  Update-ArchiveWindow
  Assert-That (((Get-CardIssueNumbers $script:LifecycleArchiveRows) -join ',') -ceq '603,601') 'Archived work did not use the same chronology'
  $script:LifecycleArchiveWindow=$null

  $context = New-RoboCardContext $repo 605 'issue' 0 '' $null
  function New-RoboCommandProcess($Script, $Context, $Mode, $Arguments, $Text) {
    $index = [array]::IndexOf($Arguments, '--requested-at')
    Assert-That ($index -ge 0) 'The Robo launch command did not receive the requested time'
    $script:processStamp = $Arguments[$index + 1]
    if ($script:failStart) { throw 'Fixture start failure' }
    return @{}
  }
  $script:failStart = $true
  Start-RoboWorkCommand $context 'start'
  $opening = $script:RoboWorkErrors[$context.key].requestedAt
  Assert-That ($opening -and $opening -ceq $script:processStamp) 'The start failure lost the time provided to Robo'
  $script:failStart = $false
  Start-RoboWorkCommand $context 'start'
  Assert-That ($opening -ceq $script:processStamp -and $opening -ceq $script:RoboWorkJobs[$context.key].requestedAt) 'Retry replaced the original opening time'
  $CardsStack.Children.Clear()
  Add-RoboWorkSection @{} @($legacy)
  $busyCard = @($CardsStack.Children | Where-Object { $_.Child.Children[0].Text -match '#605\b' })
  Assert-That ($busyCard.Count -eq 1 -and ($busyCard[0].Child.Children.Text -join ' ').Contains((Format-HudWorkStart ([datetimeoffset]$opening)))) 'Pending Robo start lacks its original timestamp before persistence'
  'Passed local/Robo card chronology, launch versus worker time, time zones, localized timestamps, equal and missing times, archive, refresh stability, and pending Robo retry.'
} finally {
  $resolved = [IO.Path]::GetFullPath($HudRoot)
  if ([IO.Path]::GetDirectoryName($resolved) -ne $tempRoot -or [IO.Path]::GetFileName($resolved) -notmatch '^hud-session-clock-[a-f0-9]{32}$') { throw "Unexpected test path $resolved" }
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
