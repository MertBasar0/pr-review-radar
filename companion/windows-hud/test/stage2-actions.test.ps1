# Exercise the actual Stage-2 handlers as ordinary script blocks, without starting the HUD.
$ErrorActionPreference = 'Stop'
$hudFile = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../pr-radar-hud.ps1')).Path
$tokens = $null
$parseErrors = $null
$tree = [Management.Automation.Language.Parser]::ParseFile($hudFile, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors -join [Environment]::NewLine) }

foreach ($name in 'Open-Stage2Dialog', 'Start-Stage2Execution') {
  $functionAst = $tree.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
  }, $true)
  if (-not $functionAst) { throw "Missing HUD function $name" }
  . ([ScriptBlock]::Create($functionAst.Extent.Text))
}
$click = $tree.Find({
  param($node)
  $node -is [Management.Automation.Language.InvokeMemberExpressionAst] -and
    $node.Expression.Extent.Text -eq '$BtnPreviewTranscript' -and $node.Member.Extent.Text -eq 'Add_Click'
}, $true)
if (-not $click) { throw 'Missing transcript click handler' }
$previewTranscript = $click.Arguments[0].ScriptBlock.GetScriptBlock()
if (-not ('System.Windows.Visibility' -as [type])) {
  Add-Type 'namespace System.Windows { public enum Visibility { Visible, Hidden, Collapsed } }'
}

function Get-EffectiveLang { 'tr' }
function Reload-LocalAuxState {}
function Update-HudView {}
function Get-LangTable {
  @{ Stage2PubHeader = 'Publish {0} {1}'; Stage2ContHeader = 'Continue {0}'; FooterFailed = 'No response' }
}
function Start-Job {
  param($ArgumentList, $ScriptBlock)
  & $ScriptBlock $ArgumentList
}
function Start-Process {
  param($FilePath, $ErrorAction)
  $script:DisplayedFile = $FilePath
}
function node {
  $script:LastInvocation = @($args)
  $mode = $args[([Array]::IndexOf($args, '--mode') + 1)]
  $session = $script:FixtureSession
  $result = [ordered]@{
    ok = $true; phase = 'settled'; repo = $session.repo; issueNumber = $session.issueNumber
    prNumber = $session.prNumber; requestId = $session.requestId; handoffId = $session.handoffId
    turnId = $session.turnId; headSha = $script:ObservedSha; localSha = $script:ObservedSha
    remoteSha = 'b' * 40; shortSha = 'aaaaaaaaaa'; numstat = @{}; statSummary = '1 file changed'
    branchName = 'topic'; summary = 'Ready'
  }
  if ($mode -eq 'preview-transcript') {
    $result.approvalHash = 'f' * 64
    $result.previewPath = Join-Path $StateDir ('handoffs/transcripts/' + $result.approvalHash + '.html')
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($result.previewPath))
    [IO.File]::WriteAllText($result.previewPath, 'fixture')
  }
  $result | ConvertTo-Json -Compress
}
function Assert-Arguments($expected) {
  foreach ($flag in $expected.Keys) {
    $index = [Array]::IndexOf($script:LastInvocation, $flag)
    if ($index -lt 0 -or $script:LastInvocation[$index + 1] -cne $expected[$flag]) {
      throw "Incorrect argument $flag on the last launcher call."
    }
  }
}

$tempParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$fixtureName = 'radar-stage2-' + [guid]::NewGuid().ToString('N')
$fixturePath = [IO.Path]::GetFullPath((Join-Path $tempParent $fixtureName))
$originalWorkspace = [Environment]::GetEnvironmentVariable('OPENCLAW_RADAR_WORKSPACE')
[void](New-Item -ItemType Directory -Path $fixturePath)
try {
  $HudRoot = $fixturePath
  $StateDir = Join-Path $HudRoot 'state'
  $HandoffScript = Join-Path $fixturePath 'fixture-launcher.mjs'
  [IO.File]::WriteAllText($HandoffScript, 'throw Error("The test must intercept node");')
  foreach ($name in 'ChkIncludeTranscript', 'TxtStage2Input', 'Stage2StatTb', 'Stage2TranscriptGrid',
    'Stage2ConfirmBorder', 'Stage2InputBorder', 'Stage2HeaderTb') {
    Set-Variable -Name $name -Value ([pscustomobject]@{ IsChecked = $false; Text = ''; Visibility = ''; ToolTip = '' })
  }
  $script:FixtureSession = [pscustomobject]@{
    phase = 'settled'; repo = 'org/base'; issueNumber = 1; prNumber = $null
    requestId = 'request'; handoffId = 'handoff'; turnId = 'turn'; headSha = 'a' * 40
  }
  $script:ObservedSha = $script:FixtureSession.headSha
  Open-Stage2Dialog $script:FixtureSession 'publish'
  if (-not $script:Stage2InspectInfo) { throw $script:Stage2InlineError }
  $ChkIncludeTranscript.IsChecked = $true
  Start-Stage2Execution
  if (-not $script:Stage2InlineError -or $script:IsRunningStage2) { throw 'Missing transcript approval gate.' }
  Assert-Arguments @{ '--mode' = 'inspect-candidate' }

  & $previewTranscript
  if (-not $script:DisplayedFile -or -not $script:Stage2TranscriptHash) { throw 'Preview did not capture the displayed transcript.' }
  Start-Stage2Execution
  Assert-Arguments @{
    '--mode' = 'publish-pr'; '--issue' = '1'; '--repo' = 'org/base'; '--expected-handoff-id' = 'handoff'
    '--expected-request-id' = 'request'; '--expected-turn-id' = 'turn'; '--expected-local-sha' = ('a' * 40)
    '--transcript-hash' = ('f' * 64)
  }
  if ($script:LastInvocation -notcontains '--include-transcript') { throw 'Missing transcript inclusion flag.' }

  $script:IsRunningStage2 = $false
  $script:FixtureSession.prNumber = 23
  Open-Stage2Dialog $script:FixtureSession 'update'
  Start-Stage2Execution
  Assert-Arguments @{
    '--mode' = 'update-pr'; '--expected-pr' = '23'; '--expected-local-sha' = ('a' * 40)
    '--expected-remote-sha' = ('b' * 40); '--expected-turn-id' = 'turn'
  }

  $script:IsRunningStage2 = $false
  Open-Stage2Dialog $script:FixtureSession 'continue'
  $TxtStage2Input.Text = 'Please review the CI failure.'
  Start-Stage2Execution
  Assert-Arguments @{
    '--mode' = 'continue'; '--expected-turn-id' = 'turn'; '--expected-request-id' = 'request'; '--expected-handoff-id' = 'handoff'
  }
  if ($script:LastInvocation -notcontains '--prompt-file') { throw 'Missing instruction file.' }

  $script:IsRunningStage2 = $false
  $script:FixtureSession.prNumber = $null
  $script:ObservedSha = 'c' * 40
  Open-Stage2Dialog $script:FixtureSession 'publish'
  Start-Stage2Execution
  if ($script:Stage2InspectInfo -or $script:IsRunningStage2 -or -not $script:Stage2InlineError) { throw 'Stale candidate was accepted.' }
  Assert-Arguments @{ '--mode' = 'inspect-candidate' }
  'Passed 5 Stage-2 handler scenarios.'
} finally {
  [Environment]::SetEnvironmentVariable('OPENCLAW_RADAR_WORKSPACE', $originalWorkspace)
  $actual = (Resolve-Path -LiteralPath $fixturePath).Path
  if ($actual -ne [IO.Path]::GetFullPath((Join-Path $tempParent $fixtureName))) { throw 'Unexpected cleanup target' }
  Remove-Item -LiteralPath $actual -Recurse -Force
}
