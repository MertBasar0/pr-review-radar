# Run with pwsh -NoProfile -STA -File concurrent-handoff-ui.test.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase
$root = Join-Path $PSScriptRoot '..'
. (Join-Path $root 'scripts/companion-workflow.ps1')
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $root 'pr-radar-hud.ps1'),[ref]$null,[ref]$errors)
if ($errors.Count) { throw ($errors.Message -join '; ') }
foreach ($name in @('Add-DirectIssueBar','Reset-HudCardList','Open-HandoffConfirmDialog','Start-CandidateHandoffLaunch')) {
  $fn = $ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name}, $true)
  . ([scriptblock]::Create($fn.Extent.Text))
}
function Get-EffectiveLang { 'tr' }
function Get-SelectedHandoffAgentObject { @{id='local-agent';label='Local agent'} }
function Update-HudView { Reset-HudCardList @{} }
function ConvertFrom-BrushHex { [Windows.Media.Brushes]::White }
function Set-StyledButton {}
function Assert-That($condition,$message) { if (-not $condition) { throw $message } }
function Start-Job([scriptblock]$ScriptBlock,$ArgumentList,$ErrorAction) {
  if ($script:FailLaunch) { throw 'fixture launch failed' }
  $script:LaunchArguments = $ArgumentList
  return @{State='Running'}
}

$CardsStack = [Windows.Controls.StackPanel]::new()
$FooterStatus = [Windows.Controls.TextBlock]::new()
$TxtClaimComment = [Windows.Controls.TextBox]::new()
$ChkSendClaim = [Windows.Controls.CheckBox]::new()
$script:ActiveFilter = 'CAND'
$script:ConfigObj = @{watch=@{repo='example/project'}}
$script:CurrentTheme = 'dark'
$HudRoot = Join-Path ([IO.Path]::GetTempPath()) ('radar-concurrent-ui-' + [guid]::NewGuid().ToString('N'))
$StateDir = Join-Path $HudRoot 'state'
$HandoffScript = Join-Path $root 'scripts/handoff-launcher.mjs'
$script:RoboWorkJobs = @{ 'example+project+11' = @{mode='start'} }
try {
  Update-HudView
  $editor = $script:DirectIssueInput
  $editor.Text = '#12'
  $editor.CaretIndex = 2
  [void]$CardsStack.Children.Add([Windows.Controls.TextBlock]::new())
  Update-HudView
  Assert-That ([object]::ReferenceEquals($editor,$script:DirectIssueInput)) 'Polling replaced the active editor'
  Assert-That ($editor.Text -ceq '#12' -and $editor.CaretIndex -eq 2 -and $CardsStack.Children.Count -eq 1) 'Polling lost the local draft or stale cards'
  $script:CurrentTheme = 'light'
  Update-HudView
  Assert-That ($script:DirectIssueInput.Text -ceq '#12') 'Restyling lost the issue draft'

  $script:PendingHandoffCandidate = [pscustomobject]@{repo='example/project';number=12}
  $script:FailLaunch = $true
  Start-CandidateHandoffLaunch
  Assert-That (-not $script:IsLaunchingHandoff -and $script:PendingHandoffCandidate.number -eq 12 -and $script:HandoffInlineError -match 'fixture') 'A startup failure wedged the form'
  $script:FailLaunch = $false
  Start-CandidateHandoffLaunch
  Assert-That ($script:IsLaunchingHandoff -and $script:LaunchingHandoffCandidate.number -eq 12 -and $null -eq $script:PendingHandoffCandidate) 'In-flight local start kept the confirmation open'
  Assert-That ($script:LaunchArguments[3] -eq 12 -and $script:LaunchArguments[4] -eq 'local-agent') 'Wrong local launch destination'
  Assert-That ($script:RoboWorkJobs.Count -eq 1 -and $script:RoboWorkJobs['example+project+11'].mode -eq 'start') 'Local launch replaced the Robo operation'
  Open-HandoffConfirmDialog ([pscustomobject]@{repo='example/project';number=13})
  Assert-That ($script:LaunchingHandoffCandidate.number -eq 12 -and $null -eq $script:PendingHandoffCandidate -and $FooterStatus.Text.Contains('#12')) 'A second local click replaced the launch owner'
  Write-Output 'Concurrent local/Robo WPF controls passed'
} finally {
  if (Test-Path -LiteralPath $HudRoot) { [IO.Directory]::Delete($HudRoot,$true) }
}
