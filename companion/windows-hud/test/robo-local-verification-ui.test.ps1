$ErrorActionPreference='Stop'
. "$PSScriptRoot/../scripts/robo-work.ps1"
. "$PSScriptRoot/../scripts/robo-local-verification.ps1"
function Assert($x,$m) {if (!$x) {throw $m}}
function Get-WorkText($tr,$en) {$tr}
function Get-RoboLocalVerificationTurn($w,$h) {$w.followups[-1]}
function Get-RoboLocalVerificationRecord($t) {$t.localVerification}
function Read-RoboWorkRecord($ctx) {$script:work}

function Show-WorkDocument($title,$body) {$script:lastDocument=$body}
function Update-HudView {}
class VerificationUiProcess : IDisposable {
  [bool]$HasExited=$true
  [void]Dispose(){}
}
function New-RoboCommandProcess($file,$ctx,$mode,$argsForCli,$stdinText) {
  Assert ($file -eq 'robo-local-verification.mjs' -and !$stdinText) 'Wrong verification worker'
  $script:calls+=@(@{mode=$mode;params=$argsForCli})
  $response=if ($mode -eq 'preview') {@{ok=$true;task='Inspect exact candidate';targets=@(@{id='local-one';label='Local'});verification=$script:work.followups[-1].localVerification}} else {
    @{ok=$true;verification=@{phase='reported';message='local result';requestId='vh'}}
  }
  @{process=[VerificationUiProcess]::new();output=[Threading.Tasks.Task]::FromResult(($response|ConvertTo-Json -Depth 4));errors=[Threading.Tasks.Task]::FromResult('')}
}
$ctx=@{key='o+r+1';repo='o/r';number=1}
$turn=@{turnId='f-t';handoffId='f-h';reportedCandidateSha=('a'*40)}
$script:work=@{turnId='root-t';handoffId='root-h';prStatus=@{headSha=('b'*40)};followups=@($turn)}
$script:calls=@()
Open-RoboLocalVerification $ctx $script:work
Open-RoboLocalVerification $ctx $script:work
Update-RoboLocalVerificationJobs
Assert ($script:calls.Count -eq 1 -and $script:calls[0].mode -eq 'preview') 'Opening or cancelling a preview dispatched work'
Close-VerificationPicker $ctx $script:VerificationPreviews[$ctx.key]
Open-RoboLocalVerification $ctx $script:work
Update-RoboLocalVerificationJobs
$inline=$script:VerificationPreviews[$ctx.key]
Assert ($inline.task -eq 'Inspect exact candidate' -and $inline.targets[0].label -eq 'Local' -and $inline.selected -eq 'local-one') 'Inline verification preview is empty'
Confirm-VerificationTarget $ctx $inline $inline.selected
Confirm-VerificationTarget $ctx $inline $inline.selected
Assert ($script:calls.Count -eq 3 -and $script:calls[-1].mode -eq 'start' -and $script:calls[-1].params -contains 'local-one' -and
  $script:calls[-1].params -contains $turn.reportedCandidateSha) 'Accepted preview did not route to the selected target and candidate'
Update-RoboLocalVerificationJobs
$turn.localVerification=@{requestId='vh'}
Open-RoboLocalVerification $ctx $script:work
Update-RoboLocalVerificationJobs
Assert ($script:calls[-1].mode -eq 'status' -and !$script:lastDocument -and $script:NightSelected -eq 'robo/o+r+1' -and $script:VerificationStatusViews[$ctx.key].requestId -eq 'vh') 'Reopening a receipt dispatched a new task'
$stamp='2026-12-07T01:22:43.006Z'
$turn.localVerification=@{requestId='vh';phase='blocked';dispatchAttempted=$false;checkedAt=$stamp}
$script:calls=@();$script:approve=$false
Open-RoboLocalVerification $ctx $script:work $stamp
Open-RoboLocalVerification $ctx $script:work $stamp
Update-RoboLocalVerificationJobs
Assert ($script:calls.Count -eq 1 -and $script:calls[0].mode -eq 'preview' -and
  ($script:calls[0].params -join ' ') -like "*--retry-checked-at $stamp*") 'Retry skipped a fresh preview or cancellation'
Close-VerificationPicker $ctx $script:VerificationPreviews[$ctx.key]
Open-RoboLocalVerification $ctx $script:work $stamp
Update-RoboLocalVerificationJobs
$inline=$script:VerificationPreviews[$ctx.key]
Assert ($inline.task -eq 'Inspect exact candidate' -and $inline.targets[0].label -eq 'Local' -and $inline.selected -eq 'local-one') 'Inline verification preview is empty'
Confirm-VerificationTarget $ctx $inline $inline.selected
Confirm-VerificationTarget $ctx $inline $inline.selected
Assert ($script:calls.Count -eq 3 -and $script:calls[-1].mode -eq 'start' -and
  ($script:calls[-1].params -join ' ') -like "*--retry-checked-at $stamp*" -and
  $script:calls[-1].params -contains 'local-one') 'A newly confirmed retry did not carry its selected agent and original receipt'
Update-RoboLocalVerificationJobs
$script:calls=@()
Open-RoboLocalVerification $ctx $script:work $stamp
$turn.localVerification.checkedAt='2026-12-07T01:22:44.001Z'
Update-RoboLocalVerificationJobs
Open-RoboLocalVerification $ctx $script:work $stamp
Assert ($script:calls.Count -eq 1 -and $script:calls[0].mode -eq 'preview' -and $script:lastDocument -match 'kaydı değişti') 'Stale retry confirmation started another verification'
Write-Host 'Local verification preview, cancellation, single dispatch, status and pre-dispatch retry passed.'

$script:sent=@()
$script:work.targetLabel='Original Robo chat'
$ctx.key='lint'
$r=@{kind='lint';task='Oxlint max-lines 731/700';operationId='preview-id';headSha=('b'*40)}
function Show-WorkDocument($title,$body,$submit,$editable,$destination) {
  Assert ($body -ceq $r.task -and $submit -eq 'Aynı Robo sohbetine gönder' -and $destination.Contains('Original Robo chat')) 'Wrong lint preview'
  if ($script:confirmLint) {return $body}
}
function Start-RoboWorkCommand($context,$mode,$arguments,$task) {
  Assert ($mode -ceq 'pr-followup' -and $arguments -contains $turn.turnId -and $arguments -contains $r.operationId -and $task -ceq $r.task) 'Wrong lint follow-up'
  $script:sent+=@($task)
}
foreach ($script:confirmLint in @($false,$true)) {
  $script:LocalVerificationJobs[$ctx.key]=@{context=$ctx;mode='lint-preview';show=$true;sourceTurn=$turn.turnId;candidate=$turn.reportedCandidateSha;
    process=[VerificationUiProcess]::new();output=[Threading.Tasks.Task]::FromResult((@{ok=$true;review=$r}|ConvertTo-Json));errors=[Threading.Tasks.Task]::FromResult('')}
  Update-RoboLocalVerificationJobs
  Assert ($script:sent.Count -eq [int]$script:confirmLint) 'Lint preview dispatched without confirmation or failed to dispatch'
}
