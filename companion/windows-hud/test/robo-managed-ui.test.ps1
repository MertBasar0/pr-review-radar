$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
. (Join-Path $PSScriptRoot '../scripts/companion-workflow.ps1')
. (Join-Path $PSScriptRoot '../scripts/companion-card.ps1')
. (Join-Path $PSScriptRoot '../scripts/robo-work.ps1')
function Get-EffectiveLang { 'tr' }
function Set-StyledButton {}
function Set-RoboRecordWatch {}
function ConvertFrom-BrushHex { [Windows.Media.Brushes]::White }
function Show-WorkDocument($Title,$Body,$Action,$Editable) {
  $script:lastDocument=@{title=$Title;body=$Body}
  if ($Editable) { return $script:inputUrl }
  if ($Action -and $script:approve) { return $Body }
}
function Start-RoboWorkCommand($Context,$Mode,$Arguments) {
  if ($Context.key -ne $ctx.key) { throw 'Wrong issue context' }
  $script:sent=(@($Mode)+$Arguments) -join ' '
}
function Assert-That($Condition,$Reason) { if (-not $Condition) { throw $Reason } }
function Set-Clipboard { param([string]$Value,[string]$ErrorAction) if ($script:clipboardBusy) {throw 'clipboard busy'}; $script:clip=$Value }
function Update-HudView {}
function Test-RoboRecordChanges { $false }
$CardsStack=[Windows.Controls.StackPanel]::new()
$ctx=New-RoboCardContext 'sample/repo' 206619 'issue' 0 'Example' $null
$work=@{repo=$ctx.repo;issueNumber=$ctx.number;targetId='target';handoffId='source';turnId='turn-2';phase='blocked';baseBranch='main';canRevise=$true;retryCandidate=$true;message='fatal: pack has 18 unresolved deltas'}
$origin='--expected-handoff-id source --expected-turn-id turn-2'
function Render { $CardsStack.Children.Clear(); Add-RoboWorkCard $ctx $work @{} }
function Control($Id) {
  $bar=$CardsStack.Children[0].Child.Children | Where-Object { $_ -is [Windows.Controls.WrapPanel] }
  $bar.Children | Where-Object { [Windows.Automation.AutomationProperties]::GetAutomationId($_) -eq "RoboWork$Id-$($ctx.key)" }
}
function Click($Id) {
  $btn=Control $Id
  Assert-That ($btn -and $btn.IsEnabled) "Missing button $Id"
  $btn.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
}
Render
foreach ($case in 'managed-draft','direct-ready','direct-draft') {
  $mode=$case.Split('-')[1]
  $script:sent=$null; $script:approve=$false
  Click 'Takeover'
  $menu=(Control 'Takeover').ContextMenu
  $idx=if ($mode -eq 'ready') {0} else {1}
  $choice=if ($case -eq 'managed-draft') {$menu.Items[0]} else {$menu.Items[1].Items[$idx]}
  $choice.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.MenuItem]::ClickEvent))
  Assert-That (-not $script:sent) 'Canceled preparation sent'
  $script:approve=$true
  $choice.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.MenuItem]::ClickEvent))
  $expected=if ($case -eq 'managed-draft') {"managed-prepare $origin --pr-mode draft"} else {"operator-publish $origin --pr-mode $mode --action confirm"}
  Assert-That ($script:sent -ceq $expected) "Wrong publication $script:sent"
  $menu.IsOpen=$false
}
foreach ($inputUrl in 'https://github.com/other/repo/pull/15','https://github.com/sample/repo/issues/15','http://github.com/sample/repo/pull/15','#0','') {
  $script:sent=$null; Click 'LinkPr'; Assert-That (-not $script:sent) "Unexpected link for '$inputUrl'"
}
foreach ($inputUrl in '#15','15','https://github.com/sample/repo/pull/15/') {
  $script:sent=$null; Click 'LinkPr'; Assert-That ($script:sent -eq "link-pr $origin --pr-number 15") "Missing link for '$inputUrl'"
}
$work.managedPublication=@{phase='pending';turnId='managed-1';prMode='ready';message='Bekleniyor.'}
Render
foreach ($name in 'Takeover','Push','Pr','Refresh','Revise','Resume','ManagedAuthorize') {
  Assert-That (-not (Control $name)) "Competing action $name"
}
Click 'ManagedStatus'; Assert-That ($script:sent -eq "managed-status $origin") 'Status sent another command'
Click 'ManagedResume'; Assert-That ($script:sent -eq "managed-resume $origin --expected-managed-turn-id managed-1") 'Wrong resume turn'
$work.managedPublication.phase='blocked'; Render
Click 'Takeover'; $fallback=(Control 'Takeover').ContextMenu
Assert-That ($fallback.Items.Count -eq 1 -and $fallback.Items[0].Items.Count -eq 2) 'Blocked managed run must only offer explicit operator choices'
$fallback.IsOpen=$false
$work.managedPublication.approvedTurnId='prior-approval'; Render
Assert-That (-not (Control 'Takeover')) 'Publication offered after earlier authorization'
$work.managedPublication.Remove('approvedTurnId')
$work.managedPublication.phase='gate'; $work.managedPublication.observedHeadSha='a'*40
Render
Assert-That (-not (Control 'ManagedAuthorize')) 'Draft-only gate misrepresented as ready publication'
$work.managedPublication.prMode='draft'; Render
$script:sent=$null; $script:approve=$false; Click 'ManagedAuthorize'; Assert-That (-not $script:sent) 'Canceled approval sent'
$script:approve=$true; Click 'ManagedAuthorize'
Assert-That ($script:sent -eq "managed-authorize $origin --expected-managed-turn-id managed-1 --expected-sha $('a'*40) --pr-mode draft") 'Approval missing identity or mode'
$work.operatorPublication=@{phase='pending';prMode='ready';message='İstek gönderildi.'}; Render
foreach ($name in 'Takeover','ManagedAuthorize','ManagedResume','Revise','Push') {
  Assert-That (-not (Control $name)) "Operator publication offered duplicate write $name"
}
Click 'OperatorObserve'; Assert-That ($script:sent -eq "operator-observe $origin") 'Operator observation targeted wrong work'
$work.operatorPublication.phase='prepared'; Render
Click 'OperatorRetry'; Assert-That ($script:sent -eq "operator-publish $origin --pr-mode ready --action confirm") 'Unsent durable request did not preserve approval'
Click 'OperatorManual'; Assert-That ($script:sent -eq "operator-manual $origin --action confirm --pr-mode ready") 'Manual handoff missing original IDs or confirmation'
$work.operatorPublication.phase='manual'; Render
Click 'OperatorManual'; Assert-That ($script:sent -eq "operator-manual $origin --action confirm --pr-mode ready") 'A manually held prompt could not be copied again'
Assert-That (-not (Control 'OperatorRetry') -and (Control 'OperatorObserve') -and (Control 'LinkPr')) 'Manual handoff allowed automation to send or hid read-only actions'
$exact="Bridge-Turn: unique`n`nTürkçe yayın talimatı."
foreach ($busy in $false,$true) {
  $script:clipboardBusy=$busy; $script:clip=$null; $script:lastDocument=$null
  $proc=[pscustomobject]@{HasExited=$true}
  $proc | Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
  $json=@{ok=$true;operatorPrompt=$exact}|ConvertTo-Json -Compress
  $script:RoboWorkJobs[$ctx.key]=@{mode='operator-manual';context=$ctx;process=$proc;
    output=[Threading.Tasks.Task]::FromResult([string]$json);errors=[Threading.Tasks.Task]::FromResult('')}
  Update-RoboWorkJobs
  Assert-That (-not $script:RoboWorkErrors.Count) 'Manual handoff reported an error'
  if ($busy) {
    Assert-That (-not $script:clip -and $script:lastDocument.body -ceq $exact) 'Busy clipboard must show the exact selectable prompt'
  } else {
    Assert-That ($script:clip -ceq $exact -and $script:lastDocument.body.Contains('bir kez gönderin')) 'Clipboard delivery changed the prompt or omitted next step'
  }
}
$work.operatorPublication.phase='sent'; Render
Assert-That (-not (Control 'OperatorRetry') -and -not (Control 'OperatorManual')) 'Submitted instruction could be delivered twice'
$work.prStatus=@{roboProof=@{files=@('src/a','src/b')};approvedPatch=$true;number=15;url='https://github.com/sample/repo/pull/15';state='open';draft=$false}
Render
Assert-That (-not (Control 'ManagedAuthorize') -and -not (Control 'Revise')) 'Publication offered after PR verified'
Click 'PrStatus'; Assert-That ($script:sent -eq 'pr-status --expected-handoff-id source') 'PR refresh incorrectly required local push'
'Passed transfer selection, ready and draft confirmations, manual PR URL validation, status, explicit resume, approval binding and linked PR refresh.'
