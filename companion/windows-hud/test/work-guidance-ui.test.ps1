# Run with pwsh -NoProfile -STA. All dispatches below are recorded by test doubles.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$ui=Join-Path $PSScriptRoot '../scripts'
. (Join-Path $ui 'companion-workflow.ps1')
. (Join-Path $ui 'companion-card.ps1')
. (Join-Path $ui 'robo-work.ps1')
. (Join-Path $ui 'night-panel.ps1')
function Assert($Condition,$Message) {if (!$Condition) {throw $Message}}
function Get-EffectiveLang {'tr'}
function Get-ObservedPR {$null}
function ConvertFrom-BrushHex {[Windows.Media.Brushes]::White}
function Set-StyledButton {}
function Update-HudView {}
function Select-NightLocalRow {throw 'The primary action asked for a source'}
function Invoke-WorkJson($ScriptFile,$Arguments) {
  if ($Arguments -contains 'read-followup-draft') {return @{ok=$true;draft=$script:savedDraft;revision='revision123'}}
  if ($Arguments -contains 'save-followup') {
    $selection=Get-Content -Raw -Encoding UTF8 -LiteralPath $Arguments[3] | ConvertFrom-Json
    $script:localDraft=@{id='new-draft';text=$selection.text.Trim()}
    return @{ok=$true;id='new-draft';status='draft'}
  }
  throw "Unexpected command $Arguments"
}
function Get-NightLocalDrafts {$script:localDraft}
function Show-WorkDocument($Title,$Body,$Action,$Editable,$ContextText) {
  $script:dialogs+=@{body=$Body;action=$Action;editable=$Editable;context=$ContextText}
  if ($script:allowSend -and $Action) {return ($Body+' edited')}
}
function Start-RoboWorkCommand($Context,$Mode,$Arguments,$Task) {$script:commands+=@{mode=$Mode;argv=$Arguments;body=$Task}}
function Start-NightLocalCommand($Session,$File,$Arguments,$Done) {$script:commands+=@{mode='local';argv=$Arguments}}
$HudRoot=$PSScriptRoot
$HandoffScript='fixture.mjs'
$head='a'*40
$ctx=New-RoboCardContext 'sample/repo' 12 'pr' 0 'Issue' $head
$pr=@{number=12;headSha=$head;url='https://github.com/sample/repo/pull/12';branch='fix-example'}
$work=@{handoffId='h';turnId='t';targetLabel='Existing Robo';targetId='saved-chat';prStatus=$pr}
$script:dialogs=@();$script:commands=@()
Open-RoboPrFollowup $ctx $work -Recommendation 'Fix CI'
Assert ($script:dialogs.Count -eq 1 -and $script:dialogs[0].editable -and $script:dialogs[0].body -ceq 'Fix CI') 'Primary did not open one editable recommendation'
Assert ($script:dialogs[0].context.Contains('saved-chat') -and $script:dialogs[0].context.Contains($head) -and $script:dialogs[0].context.Contains($pr.url)) 'Destination or exact commit missing'
Assert (!$script:commands.Count) 'Cancel dispatched a command'
$scope=@{kind='scope';sourceId=('c'*40);revision=$head;url=$pr.url}
$script:allowSend=$true
Open-RoboPrFollowup $ctx $work -Recommendation 'Examine the additional file' -RecommendedSource $scope
Assert ($script:dialogs[-1].context -match 'Salt okunur' -and ($script:commands[-1].argv -join ' ') -match '"kind":"scope"') 'Scope question lost its non-editing source'
$script:commands=@()
$script:savedDraft=@{headSha=$head;task='Specific saved instruction';source=@{kind='ci';url='https://github.com/sample/repo/actions/runs/42'};updatedAt='2026-12-06T08:00:00Z'}
$work.followups=@(@{operation=@{id='previous'};createdAt='2026-12-06T07:00:00Z'})
$script:dialogs=@();$script:allowSend=$true
Open-RoboPrFollowup $ctx $work -Recommendation 'Generic recommendation' -RecommendedSource $scope
Assert ($script:dialogs[0].context -match 'görev taslağı açıldı' -and $script:dialogs[0].context -notmatch 'Salt okunur' -and
  ($script:commands[0].argv -join ' ') -notmatch '"kind":"scope"') 'Existing operator task was relabelled as a read-only scope question'
Assert ($script:dialogs.Count -eq 1 -and $script:dialogs[0].action -match '1 mesaj gönder' -and $script:dialogs[0].body.StartsWith($script:savedDraft.task)) 'Fresh saved instruction did not open directly'
Assert ($script:commands.Count -eq 1 -and $script:commands[0].mode -eq 'pr-followup' -and $script:commands[0].body.EndsWith(' edited')) 'Edited instruction was not dispatched exactly once'
Assert (($script:commands[0].argv -join ' ') -match "--expected-sha $head" -and $script:commands[0].argv -contains '--source-json') 'Dispatch lost head or source binding'
Assert (($script:commands[0].argv -join ' ') -match '--expected-draft-revision revision123') 'Send can overwrite an edit created after this preview'
$script:commands=@();$script:dialogs=@();$script:allowSend=$false
$work.prStatus.headSha='b'*40
Open-RoboPrFollowup $ctx $work -Recommendation 'Generic recommendation'
Assert ($script:dialogs.Count -eq 1 -and $script:dialogs[0].body.Contains($head) -and $script:dialogs[0].body.Contains($work.prStatus.headSha) -and
   $script:dialogs[0].body.Contains($script:savedDraft.task) -and !$script:commands.Count) 'A stale draft was lost or silently retargeted'
$work.prStatus.headSha=$head
$script:RoboWorkJobs[$ctx.key]=@{mode='pr-followup';operationId='job1';sourceKind='conflict'}
$script:RoboPendingConflicts[$ctx.key]=@{operationId='job1'}
$script:dialogs=@()
Open-RoboPrFollowup $ctx $work -Recommendation 'Second click'
Assert (!$script:dialogs.Count -and (Get-RoboFollowupPreflightText $ctx $work)) 'Double-click opened a second editor or concealed conflict check'
$work.followups[0].operation.id='job1'
Assert (!(Get-RoboFollowupPreflightText $ctx $work)) 'Already dispatched task still labelled checking GitHub'
$script:RoboWorkJobs.Clear()
$script:RoboPendingConflicts.Clear()
$script:commands=@();$script:dialogs=@();$script:allowSend=$false
$work.followups[0].createdAt='2026-12-06T09:00:00Z'
Open-RoboPrFollowup $ctx $work -Recommendation 'Next step'
Assert ($script:dialogs[0].body -ceq 'Next step') 'An old draft displaced the new recommendation'
$follow=@{phase='blocked';dispatchState='settled';handoffId='h';turnId='t';guidanceTurnId='t';canContinueWithoutPatch=$true}
Assert (Test-RoboFollowupReady $follow) 'Settled advice-only result is blocking a new instruction'
foreach ($field in 'candidate','managedPublication','publication','updateIntent','publicationIntent','operatorPublication','reportedCandidateSha') {
  $protected=$follow.Clone();$protected[$field]=@{id='live'}
  Assert (!(Test-RoboFollowupReady $protected)) "Active $field became eligible"
}
$follow.dispatchState='dispatched'
Assert (!(Test-RoboFollowupReady $follow)) 'Uncertain delivery became eligible'
$rootWork=@{originKind='pull_request';phase='blocked';dispatchState='settled';canRevise=$true;reportedCandidateSha=$head}
Assert (Test-RoboRootFollowupReady $rootWork) 'A settled owned root was incorrectly treated as a follow-up'
$rootWork.updateIntent=@{sha=$head}
Assert (!(Test-RoboRootFollowupReady $rootWork)) 'Pending owned branch publication was skipped'
$panel=[Windows.Controls.WrapPanel]::new()
foreach ($id in 'RoboWorkOpenPr-x','RoboWorkChat-x','RoboWorkFollowup-x','LocalWorkContinue-1','RoboWorkPrStatus-x') {
  $button=[Windows.Controls.Button]::new()
  [Windows.Automation.AutomationProperties]::SetAutomationId($button,$id)
  [void]$panel.Children.Add($button)
}
Set-WorkDetailPresentation $panel @{}
Assert (@($panel.Children | Where-Object Visibility -eq 'Visible').Count -eq 2 -and $panel.Children.Count -eq 5) 'Expanded details duplicated controls or removed their commands'
$sess=@{repo='sample/repo';issueNumber=11;prNumber=12;requestId='q';handoffId='h';turnId='t';phase='published'}
$observed=@{state='OPEN';headRefOid=$head;url=$pr.url}
$script:allowSend=$true;$script:dialogs=@()
Save-NightLocalTask $sess $observed evidence -Recommendation 'Verify on a Mac'
Assert ($script:dialogs.Count -eq 1 -and $script:dialogs[0].body.StartsWith('Verify on a Mac') -and $script:dialogs[0].action -match '1 talimat gönder') 'Local follow-up was not editable and approved in one step'
Assert ($script:commands.Count -eq 1 -and $script:commands[0].argv -contains 'new-draft' -and $script:commands[0].argv -contains 'continue') 'Local send lost its draft identity'
$script:commands=@();$script:dialogs=@();$sess.phase='running'
Save-NightLocalTask $sess $observed evidence -Recommendation 'Wait for review'
Assert (!$script:commands.Count -and $script:dialogs[0].action -match 'Taslak') 'Draft-only local action dispatched a command'
$script:NightHome=$false
function Get-NightWorkModel($Row) {@{key=$Row.key;identity='Yerel ajan · #11';title='PR';recommendationSource='Yerel ajan önerisi';recommendation='Verify on a Mac'}}
$CardsStack=[Windows.Controls.StackPanel]::new()
Add-RadarWorkLink @{key='local/sample/repo#11'} @{}
$buttons=@(Get-NightButtons $CardsStack)
Assert ($buttons.Count -eq 1 -and !$script:NightHome) 'Radar rendered duplicate actions or navigated on its own'
$buttons[0].RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
Assert ($script:NightHome -and $script:NightSelected -ceq 'local/sample/repo#11') 'Radar shortcut failed to open the matching work'
'Passed direct follow-up editing, draft precedence, destination binding, cancellation, one-send authorization, protected turns and compact navigation.'
