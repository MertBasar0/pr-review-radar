$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
. "$PSScriptRoot/../scripts/companion-workflow.ps1"
. "$PSScriptRoot/../scripts/companion-card.ps1"
. "$PSScriptRoot/../scripts/robo-work.ps1"
. "$PSScriptRoot/../scripts/night-panel.ps1"
function Assert($condition,$message) {if (!$condition) {throw $message}}
function Get-EffectiveLang {'tr'}
function Update-HudView {}
function Invoke-WorkJson { @{ok=$true;targets=@()} }
function Get-ObservedPR { $null }
function Set-RoboRecordWatch {}
function Format-RelativeAge {'az önce'}
function Set-StyledButton {}
function ConvertFrom-BrushHex { [Windows.Media.Brushes]::White }
function Show-RoboQuestion($context,$targets,$selected,$follow,$implementation,$task) {
  Assert ($context.kind -eq 'pr' -and $context.sha -eq $head -and !$follow -and $implementation) 'Expected the current PR head and a new conversation picker'
  if ($script:acceptStart) {@{target='fresh-chat';question='Check CI'}}
}
function Start-RoboWorkCommand($context,$mode,$arguments,$task,$preview) {
  $script:sent=@{mode=$mode;arguments=$arguments;task=$task;preview=$preview;context=$context}
}
function Show-WorkDocument($title,$body,$action) {
  $script:lastBody=$body
  if ($action -and $script:approve) {return $body}
}
function Read-RoboWorkRecord {return $null}
function Click($suffix) {
  $b=Get-NightButtons $CardsStack|Where-Object {[Windows.Automation.AutomationProperties]::GetAutomationId($_) -eq "RoboWork$suffix-$($ctx.key)"}|Select-Object -First 1
  Assert ($b -and $b.IsEnabled) "Missing $suffix"
  $b.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
}
function Render { $CardsStack.Children.Clear(); Add-RoboWorkCard $ctx $work @{} }
$head='a'*40
$candidate='b'*40
$ctx=New-RoboCardContext 'sample/repo' 22 'pr' 0 'Fix example' ('c'*40)
$HudRoot=$PSScriptRoot
$CardsStack=[Windows.Controls.StackPanel]::new()
$pr=@{number=22;url='https://github.com/sample/repo/pull/22';state='open';headSha=$head;authorId=43;author='alice';fork='alice/repo';branch='fix-example';checkedAt=[datetimeoffset]::Now}
$result=@{prStatus=$pr;title='Fix example';bindingHash='binding-proof'}
$script:acceptStart=$false
Open-RoboOwnedPr $ctx $result
Assert (!$script:sent -and !$script:NightHome) 'Canceled selection dispatched a command or moved to Work'
$script:acceptStart=$true
Open-RoboOwnedPr $ctx $result
Assert ($script:sent.mode -eq 'start-pr' -and $script:sent.task -eq 'Check CI') 'Start did not use the PR work command'
Assert (($script:sent.arguments -join ' ') -match "--target fresh-chat --pr-number 22 --expected-sha $head --pr-binding-hash binding-proof") 'Unbound current head, branch identity or target'
Assert ($script:NightSelected -eq "robo/$($ctx.key)" -and $script:NightHome) 'New PR job is not selected in Work'
$script:sent=$null
Open-RoboOwnedPr $ctx @{existingWork=@{repo='sample/repo';issueNumber=17}}
Assert (!$script:sent -and $script:NightSelected -eq 'robo/sample+repo+17') 'Existing PR job dispatched a duplicate'
$work=@{repo='sample/repo';issueNumber=22;originKind='pull_request';title='Fix example';prStatus=$pr;prBinding=@{author='alice';authorId=43};targetId='fresh-chat';handoffId='h';turnId='t';phase='review';dispatchState='settled';baseSha=$head;candidate=@{sha=$candidate;diff='diff';files=@('a.txt')}}
$row=@{context=$ctx;work=$work}
Render
$model=Get-NightWorkModel $row
Assert ($model.action.code -eq 'OwnedUpdate' -and $model.identity -eq 'Robo · PR #22') 'Existing PR card shows a duplicate issue, wrong author or wrong main action'
$ids=@(Get-NightButtons $CardsStack|ForEach-Object {[Windows.Automation.AutomationProperties]::GetAutomationId($_)})
Assert (!($ids -match '^RoboWork(?:Takeover|Push|Pr|FollowupPrepare|Followup)-')) 'Bot publication or new task leaked into the owned candidate review'
Click 'OwnedUpdate'
Assert ($script:sent.mode -eq 'preview-pr-update') 'Review of owned PR update dispatched a publish'
$request=$script:sent.preview
$preview=@{approvalHash='approval';publisher='alice';prNumber=22;sha=$candidate;baseSha=$head;fork='alice/repo';branch='fix-example'}
$script:sent=$null
Confirm-RoboWorkPublication $ctx $request $preview
Assert (!$script:sent -and $script:lastBody.Contains('@alice') -and $script:lastBody.Contains('alice/repo:fix-example')) 'Missing branch/account in approval or canceled preview published'
$script:approve=$true
Confirm-RoboWorkPublication $ctx $request $preview
Assert ($script:sent.mode -eq 'publish-pr-update' -and ($script:sent.arguments -join ' ') -match '--approval-hash approval') 'Confirmed candidate lost its publication receipt'
$work.phase='answered'
Render
Assert ((Get-NightWorkModel $row).action.code -eq 'Followup') 'Settled human-owned PR did not offer the next task'
$work.prBinding.authorId=44
Assert ((Get-NightWorkModel $row).action.code -eq 'detail') 'A changed author identity enabled another task'
'Passed owned PR attach, cancellation, existing-job routing, author binding and separate exact-branch approval.'
