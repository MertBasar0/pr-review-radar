$ErrorActionPreference='Stop'
. "$PSScriptRoot/../scripts/robo-work.ps1"
function Assert($ok,$msg) {if (!$ok) {throw $msg}}
function Get-WorkText($tr,$en) {$tr}
function Get-RoboFailureText($result) {$result.message}
function Update-HudView {}
function Test-RoboRecordChanges {return $false}
class SimulatedWorker : System.IDisposable {
  [bool]$HasExited=$true
  [void]Dispose() {}
}
$script:calls=@()
function New-RoboCommandProcess($file,$context,$mode,$params,$inputText) {
  $script:calls+=@{params=$params;task=$inputText;mode=$mode}
  $response=@{ok=$true}
  if ($script:responseCode) {
    $response=@{ok=$false;code=$script:responseCode;draftSaved=$true;draftRevision='next-version';message='read failed'}
  }
  return @{process=[SimulatedWorker]::new();output=[Threading.Tasks.Task]::FromResult(($response|ConvertTo-Json));errors=[Threading.Tasks.Task]::FromResult('')}
}
$ctx=@{repo='sample/repo';number=2;key='sample+repo+2'}
$op=[guid]::NewGuid().ToString()
$params=@('--source-json','{"kind":"conflict","url":"https://github.com/sample/repo/pull/2"}','--operation-id',$op,
  '--expected-sha',('a'*40),'--expected-draft-revision','absent','--expected-handoff-id','h','--expected-turn-id','t','--task-stdin')
$task="Original command"
$file=[IO.Path]::Combine([IO.Path]::GetTempPath(),"pr-radar-conflict-$PID-$op.hold")
try {
  $script:responseCode='SOURCE_PENDING'
  Start-RoboWorkCommand $ctx 'pr-followup' $params $task
  $observed=& node -e "console.log(require('node:fs').statSync(process.argv[1]).isFile(),process.ppid)" $file
  Assert ($LASTEXITCODE -eq 0 -and $observed -eq "true $PID") 'Node child cannot see the live Windows lease'
  Update-RoboWorkJobs
  $wait=$script:RoboPendingConflicts[$ctx.key]
  Assert ($wait.retryAt -gt [datetime]::UtcNow -and !$script:RoboWorkJobs.Count) 'Busy GitHub held the card instead of scheduling a recheck'
  Start-RoboWorkCommand $ctx 'pr-followup' $params 'Double click'
  Assert ($script:calls.Count -eq 1) 'Duplicate approval started an extra command'
  $wait.retryAt=[datetime]::UtcNow.AddSeconds(-1)
  $script:responseCode=$null
  Update-RoboWorkJobs
  $second=$script:calls[-1]
  Assert ($script:calls.Count -eq 2 -and $second.params -contains '--resume-source-check' -and $second.task -ceq $task) 'Lost original approval or text on retry'
  Assert ($second.params[[array]::IndexOf($second.params,'--operation-id')+1] -ceq $op -and
    $second.params[[array]::IndexOf($second.params,'--expected-draft-revision')+1] -ceq 'next-version') 'Wrong operation or draft on retry'
  Update-RoboWorkJobs
  Assert (!$script:RoboPendingConflicts.Count -and !(Test-Path -LiteralPath $file)) 'Completed operation retained its authorization'
  $script:responseCode='SOURCE_PENDING'
  Start-RoboWorkCommand $ctx 'pr-followup' $params $task
  Update-RoboWorkJobs
  Stop-RoboPendingConflicts
  Update-RoboWorkJobs
  Assert (!(Test-Path -LiteralPath $file) -and $script:calls.Count -eq 3) 'Cancellation requeued a task'
  $script:responseCode='PR_STATUS_UNAVAILABLE'
  Start-RoboWorkCommand $ctx 'pr-followup' $params $task
  Update-RoboWorkJobs
  Assert (!$script:RoboPendingConflicts.Count -and $script:RoboWorkErrors[$ctx.key].code -eq 'PR_STATUS_UNAVAILABLE') 'HTTP failure was retried automatically'
} finally {Stop-RoboPendingConflicts}
Write-Host 'Passed Windows cross-process lease, one approval across probes, source-checked retries, cancellation and failure handling.'
