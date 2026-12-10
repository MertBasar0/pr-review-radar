# Work records and consultation records have independent lifetimes.
. "$PSScriptRoot/robo-pr-guidance.ps1"
$script:RoboWorkJobs = @{}
$script:RoboPendingConflicts = @{}
$script:RoboWorkErrors = @{}
$script:RoboWorkWatch = @{}
$script:RoboWorkDrafts = @{}
$script:RoboWorkBlockers = @{}

function Resolve-RoboWorkIssueInput([string]$Text, [string]$DefaultRepo) {
  $repo = $DefaultRepo
  if ($Text.Trim() -match '^https://github\.com/([\w.-]+/[\w.-]+)/issues/([1-9]\d*)/?$') {
    $repo=$Matches[1]; $digits=$Matches[2]
  } elseif ($Text.Trim() -match '^#?([1-9]\d*)$') {
    $digits=$Matches[1]
  } else { return }
  $number=0
  if ([int]::TryParse($digits,[ref]$number)) { New-RoboCardContext $repo $number 'issue' 0 '' $null }
}

function Read-RoboWorkRecord($Context) {
  if (-not $Context) {return}
  $work = Read-JsonFileSafe (Join-Path $StateDir ("robo-work/" + $Context.key + '.json'))
  if ($work -and $work.repo -eq $Context.repo -and $work.issueNumber -eq $Context.number) {return $work}
}

# A reported SHA identifies something to retrieve and test. It never grants
# publication approval or replaces the locally verified candidate record.
function Get-RoboLocalVerificationTurn($Work,[string]$ObservedHead) {
  if ($Work.originKind -ne 'pull_request' -or !$Work.handoffId -or !$Work.turnId -or !$Work.targetId -or
      $Work.dispatchState -ne 'settled' -or !(Test-RoboRootFollowupReady $Work) -or (Test-RoboTransferPending $Work)) {return}
  $turn=@($Work.followups | Where-Object {$_}) | Select-Object -Last 1
  if (!$turn -or $turn.phase -ne 'blocked' -or $turn.dispatchState -ne 'settled' -or !$turn.handoffId -or !$turn.turnId -or
      $turn.guidanceTurnId -cne $turn.turnId -or !$turn.requestId -or !$turn.operation.id -or
      $turn.artifactOwnerHandoffId -cne $Work.handoffId -or $turn.targetId -cne $Work.targetId -or
      !$Work.storeKey -or $turn.storeKey -cne $Work.storeKey -or !$Work.chatKey -or $turn.chatKey -cne $Work.chatKey -or
      $turn.repo -ne $Work.repo -or $turn.issueNumber -ne $Work.issueNumber -or (Test-RoboTransferPending $turn)) {return}
  $pr=$Work.prStatus
  $binding=$Work.prBinding
  if ($pr.state -ne 'open' -or $binding.repo -ne $Work.repo -or $binding.number -ne $Work.issueNumber -or
      $pr.number -ne $binding.number -or $turn.prNumber -ne $pr.number -or !$binding.authorId -or
      $pr.authorId -ne $binding.authorId -or !$binding.author -or $pr.author -ne $binding.author -or
      !$binding.fork -or $pr.fork -ne $binding.fork -or !$binding.branch -or $pr.branch -cne $binding.branch -or
      $turn.branch -cne $pr.branch -or !$binding.base -or $pr.base -cne $binding.base -or
      $pr.url -ne "https://github.com/$($Work.repo)/pull/$($Work.issueNumber)" -or $binding.url -ne $pr.url -or
      $turn.updatePullRequest.url -ne $pr.url -or $turn.updatePullRequest.expectedHeadSha -cne $pr.headSha -or
      $pr.headSha -cnotmatch '^[a-f0-9]{40}$' -or $ObservedHead -cne $pr.headSha -or $turn.baseSha -cne $pr.headSha -or
      $turn.reportedCandidateSha -cnotmatch '^[a-f0-9]{40}$' -or $turn.reportedCandidateSha -ceq $pr.headSha) {return}
  return $turn
}

function Get-RoboLocalVerificationRecord($Follow) {
  $v=$Follow.localVerification
  if ($v.version -eq 1 -and $v.requestId -and $v.targetId -and $Follow.handoffId -and $Follow.turnId -and
      $v.sourceHandoffId -ceq $Follow.handoffId -and $v.sourceTurnId -ceq $Follow.turnId -and
      $v.candidateSha -cmatch '^[a-f0-9]{40}$' -and $v.candidateSha -ceq $Follow.reportedCandidateSha -and
      $v.prHeadSha -ceq $Follow.baseSha -and $v.phase -in @('starting','running','uncertain','reported','blocked','failed')) {return $v}
}

function Test-RoboLintCorrection($Turn,$Verification) {
  $run=$Verification.independentTestRun
  if (!$Turn -or !$Verification -or $Verification.phase -ne 'reported' -or $Verification.pushIntent -or
      !$run.candidateSha -or $run.candidateSha -cne $Turn.reportedCandidateSha -or @($run.checks).Count -ne 2) {return $false}
  $vitest=@($run.checks | Where-Object {$_.log -cmatch '^vitest-[a-f0-9]{16}\.log$' -and $null -ne $_.exitCode -and $_.exitCode -eq 0})
  $lint=@($run.checks | Where-Object {$_.log -cmatch '^oxlint-[a-f0-9]{16}\.log$' -and $_.exitCode -gt 0})
  return $vitest.Count -eq 1 -and $lint.Count -eq 1
}

function Get-RoboLocalVerificationRetryStamp($Verification) {
  $neverStarted=$Verification.phase -ceq 'blocked' -and $Verification.dispatchAttempted -is [bool] -and !$Verification.dispatchAttempted
  $finishedWithoutResult=$Verification.phase -ceq 'failed' -and $Verification.handoffId -and $Verification.turnId -and !$Verification.independentTestRun
  if (!$neverStarted -and !$finishedWithoutResult) {return}
  $stamp=$Verification.checkedAt
  # The worker always writes Date.toISOString(). Some PowerShell JSON readers parse it into a date.
  if ($stamp -is [datetime] -or $stamp -is [datetimeoffset]) {
    return $stamp.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'",[cultureinfo]::InvariantCulture)
  }
  if ($stamp -is [string] -and $stamp -cmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$') {return $stamp}
}

function Get-RoboLocalVerificationEvent($Verification) {
  $sha=$Verification.candidateSha.Substring(0,8)
  if ($Verification.independentTestRun.candidateSha -ceq $Verification.candidateSha -and $Verification.independentTestRun.summary) {
    return (Get-WorkText 'Bağımsız doğrulama' 'Independent verification')+' · '+$Verification.independentTestRun.summary
  }
  if ($Verification.phase -eq 'blocked' -and $Verification.dispatchAttempted -is [bool] -and !$Verification.dispatchAttempted) {
    return Get-WorkText "Yerel ajan başlamadı · $sha" "Local agent did not start · $sha"
  }
  switch ($Verification.phase) {
    'starting' {Get-WorkText "Yerel doğrulama hazırlanıyor · $sha" "Starting local verification · $sha"}
    'running' {Get-WorkText "Yerel ajan adayı kontrol ediyor · $sha" "Local agent checking the candidate · $sha"}
    'uncertain' {Get-WorkText "Yerel ajanın turu teyit bekliyor · $sha" "Local verification turn needs confirmation · $sha"}
    'reported' {Get-WorkText "Yerel ajan doğrulama raporunu gönderdi · $sha" "Local agent returned a verification report · $sha"}
    'blocked' {Get-WorkText "Yerel doğrulamada engel var · $sha" "Local verification is blocked · $sha"}
    'failed' {Get-WorkText "Yerel doğrulama başarısız · $sha" "Local verification failed · $sha"}
  }
}

function Get-RoboWorkBlocker($Context,$Work) {
  if (!$Context -or !$Work) {return}
  $entry=$script:RoboWorkBlockers[$Context.key]
  $stored=$Work.chatBlocker
  if ($stored -and $stored.targetId -cne $Work.targetId) {return}
  if ($entry -and $entry.sourceHandoff -ceq $Work.handoffId -and $entry.sourceTurn -ceq $Work.turnId) {
    if (($stored -and $stored.handoffId -ceq $entry.blocker.handoffId -and $stored.turnId -ceq $entry.blocker.turnId -and
        $stored.state -eq $entry.blocker.state -and $stored.canVerify -eq $entry.blocker.canVerify) -or
        (!$stored -and $entry.blocker.state -eq 'available')) {return $entry.blocker}
  }
  return $stored
}

function Inspect-RoboChatBlocker($Context,$Work) {
  if ($script:NightHome) {Set-NightSelected ("robo/"+$Context.key) $false}
  Start-RoboWorkCommand $Context 'inspect-chat-blocker' @('--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId)
}

function Confirm-RoboBlockerVerification($Context,$Work,$Blocker) {
  if (!$Blocker.canVerify -or !$Blocker.handoffId -or !$Blocker.turnId) {return}
  $title=Get-WorkText 'Kaydedilmiş yanıtı doğrula' 'Verify saved reply'
  $body=@((Get-RoboContextLabel $Context),$Blocker.previousTitle,"$($Blocker.handoffId) · $($Blocker.turnId)",
    (Get-WorkText 'Clawhandoff bu turun kaydedilmiş yanıtını yeniden doğrulayacak. Yeni Robo mesajı: 0.' 'Clawhandoff will retry verification of this saved reply. New Robo messages: 0.')) -join [Environment]::NewLine
  if ($null -ne (Show-WorkDocument $title $body $title)) {
    Start-RoboWorkCommand $Context 'verify-chat-blocker' @('--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId,
      '--blocker-handoff-id',$Blocker.handoffId,'--blocker-turn-id',$Blocker.turnId)
  }
}

function Show-RoboWorkInList($Context) {
  $script:NightHome=$true
  $script:NightFilter='all'
  $script:NightSelected="robo/$($Context.key)"
  Update-HudView
}

function Add-RoboPrWorkControl($ParentPanel,$Item,$Pal) {
  $ctx=New-RoboCardContext $Item.repo $Item.number 'pr' 0 $Item.untrustedTitle $Item.headRefOid
  if (!$ctx) {return}
  $work=Read-RoboWorkRecord $ctx
  $existing=$work.originKind -eq 'pull_request' -and $work.prStatus.number -eq $ctx.number
  $label=if ($existing) {Get-WorkText 'Robo işini aç' 'Open Robo job'} else {Get-WorkText "PR’ı Robo oturumuna bağla…" 'Connect PR to a Robo conversation…'}
  $button=New-WorkButton $label {
    if ($existing) {
      if (Test-WorkArchived 'robo' $work) {Open-WorkArchive} else {Show-RoboWorkInList $ctx}
    } else {Start-RoboWorkCommand $ctx 'inspect-owned-pr' @('--pr-number',[string]$ctx.number)}
  }.GetNewClosure() $Pal
  $button.IsEnabled=!$script:RoboWorkJobs.ContainsKey($ctx.key)
  $button.HorizontalAlignment='Left'
  [Windows.Automation.AutomationProperties]::SetAutomationId($button,"RoboWorkAttachPr-$($ctx.key)")
  [void]$ParentPanel.Children.Add($button)
  $errorRow=$script:RoboWorkErrors[$ctx.key]
  if ($errorRow.mode -eq 'inspect-owned-pr') {[void]$ParentPanel.Children.Add((New-ArchiveNote $errorRow.message $Pal.AccentFail))}
}

function Open-RoboOwnedPr($Context,$Result) {
  if ($Result.existingWork) {
    $other=New-RoboCardContext $Result.existingWork.repo $Result.existingWork.issueNumber 'issue' 0 '' $null
    if (!$other -or $other.repo -ne $Context.repo) {throw (Get-WorkText 'Bağlı iş kaydı doğrulanamadı.' 'The linked work record could not be verified.')}
    if (Test-WorkArchived 'robo' (Read-RoboWorkRecord $other)) {Open-WorkArchive} else {Show-RoboWorkInList $other}
    return
  }
  $pr=$Result.prStatus
  if ($pr.state -ne 'open' -or $pr.number -ne $Context.number -or $pr.headSha -notmatch '^[a-f0-9]{40}$' -or !$Result.bindingHash) {
    throw (Get-WorkText 'Açık PR veya güncel commit doğrulanamadı.' 'The open PR or its current commit could not be verified.')
  }
  $ctx=New-RoboCardContext $Context.repo $Context.number 'pr' 0 $Result.title $pr.headSha
  $ctx | Add-Member -NotePropertyName prStatus -NotePropertyValue $pr
  $list=Invoke-WorkJson (Join-Path $HudRoot 'scripts/robo-work.mjs') @('--mode','targets','--repo',$ctx.repo,'--issue',[string]$ctx.number)
  if (!$list.ok) {throw (Get-RoboFailureText $list)}
  $draft=$script:RoboWorkDrafts[$ctx.key]
  $selected=if ($draft) {$draft.target} else {$list.suggestedTargetId}
  $choice=Show-RoboQuestion $ctx @($list.targets | Where-Object id) $selected $false $true $draft.task
  if (!$choice) {return}
  $arguments=@('--target',$choice.target,'--pr-number',[string]$pr.number,'--expected-sha',$pr.headSha,'--pr-binding-hash',$Result.bindingHash,'--operation-id',[guid]::NewGuid().ToString(),'--task-stdin')
  Start-RoboWorkCommand $ctx 'start-pr' $arguments $choice.question
  Show-RoboWorkInList $ctx
}

function Close-RoboConflictCheck([string]$Key) {
  $pending=$script:RoboPendingConflicts[$Key]
  if ($pending) {
    $pending.lease.Dispose()
    $script:RoboPendingConflicts.Remove($Key)
  }
}

function Stop-RoboPendingConflicts {
  foreach ($key in @($script:RoboPendingConflicts.Keys)) {Close-RoboConflictCheck $key}
}

function Start-RoboWorkCommand($Context, $Mode, $Arguments=@(), [string]$TaskText='', $Preview=$null) {
  $jobKey=if ($Mode -in @('inspect-turn','inspect-pr-scope','followup-draft')) {"$($Context.key)/$Mode"} else {$Context.key}
  if ($script:RoboWorkJobs.ContainsKey($jobKey)) {return}
  $pending=$script:RoboPendingConflicts[$Context.key]
  if ($Mode -eq 'pr-followup' -and $pending -and $Arguments -notcontains '--resume-source-check') {return}
  $draft=$script:RoboWorkDrafts[$Context.key]
  $requestedAt=if ($draft) {$draft.requestedAt} else {$script:RoboWorkErrors[$Context.key].requestedAt}
  if ($Mode -in @('start','start-pr')) {
    if (-not $requestedAt) {
      $requestedAt=[datetime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [cultureinfo]::InvariantCulture)
    }
    $targetIndex=[array]::IndexOf($Arguments,'--target')
    if ($targetIndex -ge 0 -and $targetIndex + 1 -lt $Arguments.Count) {
      $script:RoboWorkDrafts[$Context.key]=@{context=$Context; mode=$Mode; target=$Arguments[$targetIndex+1]; arguments=$Arguments; task=$TaskText; requestedAt=$requestedAt; canInspect=$false; review=$null}
    }
    $Arguments+=@('--requested-at',$requestedAt)
  } elseif ($Mode -in @('inspect-target','release-target') -and $draft) {
    $previousReview=$draft.review
    $draft.review=$null
  }
  $script:RoboWorkErrors.Remove($Context.key)
  try {
    if ($Mode -eq 'pr-followup') {
      $i=[array]::IndexOf($Arguments,'--source-json')
      $sourceKind=if ($i -ge 0) {($Arguments[$i+1] | ConvertFrom-Json).kind}
      $i=[array]::IndexOf($Arguments,'--operation-id')
      $operationId=if ($i -ge 0) {$Arguments[$i+1]}
      if ($sourceKind -eq 'conflict' -and $Arguments -contains '--expected-draft-revision' -and !$pending) {
        if ($Arguments -contains '--resume-source-check' -or $operationId -notmatch '^[0-9a-fA-F-]{36}$') {return}
        $file=[IO.Path]::Combine([IO.Path]::GetTempPath(),"pr-radar-conflict-$PID-$operationId.hold")
        $lease=[IO.FileStream]::new($file,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,
          [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete,4096,[IO.FileOptions]::DeleteOnClose)
        $Arguments+=@('--source-check-owner',[string]$PID)
        $pending=@{lease=$lease;context=$Context;operationId=$operationId;arguments=$Arguments;task=$TaskText;retryAt=$null;retryCount=0}
        $script:RoboPendingConflicts[$Context.key]=$pending
      }
    }
    $job=New-RoboCommandProcess 'robo-work.mjs' $Context $Mode $Arguments $TaskText
    $job.context=$Context; $job.preview=$Preview; $job.mode=$Mode; $job.requestedAt=$requestedAt
    if ($Mode -in @('pr-followup','inspect-chat-blocker','verify-chat-blocker')) {
      foreach ($pair in @(@('sourceHandoff','--expected-handoff-id'),@('sourceTurn','--expected-turn-id'))) {
        $index=[array]::IndexOf($Arguments,$pair[1])
        if ($index -ge 0 -and $index+1 -lt $Arguments.Count) {$job[$pair[0]]=$Arguments[$index+1]}
      }
    }
    if ($Mode -eq 'pr-followup') {
      $job.operationId=$operationId
      $job.sourceKind=$sourceKind
      $job.trackedConflict=[bool]$pending
    }
    if ($Mode -eq 'release-target') {$job.previousReview=$previousReview}
    if ($Mode -in @('preview','publish')) {
      $job.action=$Arguments[[array]::IndexOf($Arguments,'--action')+1]
    }
    $script:RoboWorkJobs[$jobKey]=$job
  } catch {
    if ($Mode -eq 'pr-followup') {Close-RoboConflictCheck $Context.key}
    $script:RoboWorkErrors[$Context.key]=@{context=$Context; mode=$Mode; requestedAt=$requestedAt; message=$_.Exception.Message}
  }
  Update-HudView
}

function Open-RoboWork($Context) {
  if (-not $Context -or $script:RoboWorkJobs.ContainsKey($Context.key)) {return}
  if ($Context.kind -eq 'pr') {
    Start-RoboWorkCommand $Context 'inspect-owned-pr' @('--pr-number',[string]$Context.number)
    return
  }
  if (Read-RoboWorkRecord $Context) {
    Show-WorkDocument (Get-RoboContextLabel $Context) (Get-WorkText 'İş oturumları bölümündeki Robo kartını kullanabilirsiniz.' 'Use the Robo card in Work sessions.')
    return
  }
  $list=Invoke-WorkJson (Join-Path $HudRoot 'scripts/robo-work.mjs') @('--mode','targets','--repo',$Context.repo,'--issue',[string]$Context.number)
  if (-not $list.ok) { Show-WorkDocument 'Robo' (Get-RoboFailureText $list); return }
  $targets=@($list.targets | Where-Object id)
  $draft=$script:RoboWorkDrafts[$Context.key]
  $selected=if ($draft) {$draft.target} else {$list.suggestedTargetId}
  $choice=Show-RoboQuestion $Context $targets $selected $false $true $draft.task
  if ($choice) {
    Start-RoboWorkCommand $Context 'start' @('--target',$choice.target,'--operation-id',[guid]::NewGuid().ToString(),'--task-stdin') $choice.question
  }
}

function Open-RoboWorkRevision($Context,$Work) {
  $message=Show-WorkDocument (Get-RoboContextLabel $Context) '' (Get-WorkText "Robo’ya düzeltme isteğini gönder" 'Send revision request to Robo') $true
  if ($message -and $message.Trim()) {
    $params=@('--expected-turn-id',$Work.turnId,'--expected-handoff-id',$Work.handoffId,'--operation-id',[guid]::NewGuid().ToString(),'--task-stdin')
    Start-RoboWorkCommand $Context 'revise' $params $message.Trim()
  }
}

function Get-RoboFollowupPreflightText($Context,$Work) {
  $pending=$script:RoboPendingConflicts[$Context.key]
  if ($pending.retryAt) {return Get-WorkText "GitHub çakışmayı hesaplıyor. Sonraki kontrol $($pending.retryAt.ToLocalTime().ToString('HH:mm:ss'))." "GitHub is calculating conflicts. Next check at $($pending.retryAt.ToLocalTime().ToString('HH:mm:ss'))."}
  $job=$script:RoboWorkJobs[$Context.key]
  if ($pending -and $job.mode -eq 'pr-followup' -and $job.sourceKind -eq 'conflict' -and $job.operationId -and
      $Work.followups.operation.id -notcontains $job.operationId) {
    return Get-WorkText 'GitHub çakışmayı kontrol ediyor…' 'Checking the conflict on GitHub…'
  }
}

function Select-RoboPrFollowupSource($Context,$Pr,$SavedDraft) {
  $view=Get-ObservedPR ([pscustomobject]@{repo=$Context.repo;prNumber=$pr.number})
  $choices=@(
    if ($SavedDraft.task) {@{label=(Get-WorkText 'Kaydedilmiş taslak' 'Saved draft');task=$SavedDraft.task;source=$SavedDraft.source;draftHead=$SavedDraft.headSha}}
    if ($pr.mergeable -eq $false) {@{label=(Get-WorkText 'Dal çakışması' 'Branch conflicts');task=(Get-WorkText 'Hedef dalla çakışan dosyaları incele ve testleriyle düzelt.' 'Resolve the merge conflicts and report the tests.');source=@{kind='conflict';url=$pr.url}}}
    if ($view.headRefOid -eq $pr.headSha) {
      if ($view.ciState -eq 'failed') {
        foreach ($url in $view.failingCheckUrls) {if ($url) {@{label="CI · $url";task=(Get-WorkText 'Başarısız CI kontrolünü incele ve testleriyle düzelt.' 'Investigate the failing CI job and fix it with tests.');source=@{kind='ci';url=$url}}}}
      }
      foreach ($kind in @('thread','comment')) {
        $rows=if ($kind -eq 'thread') {$view.reviewThreads} else {$view.commentRevisions}
        foreach ($r in $rows) {
          if ($r.id -and $r.revision -and $r.url -and -not $r.resolved -and -not $r.outdated) {
            @{label="@$($r.author) · $($r.excerpt)";task=(Get-WorkText 'Seçilen geri bildirimi incele. Sonucu ve gereken düzeltmeyi testleriyle bildir.' 'Inspect the selected feedback and report any fix and tests.');source=@{kind=$kind;sourceId=$r.id;revision=$r.revision;url=$r.url};excerpt=$r.excerpt}
          }
        }
      }
    }
    @{label=(Get-WorkText 'Özel görev veya kanıt isteği' 'Custom task or evidence request');task=(Get-WorkText 'Bu PR için güncel durumu incele. Sonucu ve varsa gereken düzeltmeyi testleriyle bildir.' 'Inspect the current PR and report the result, including tests for any proposed change.')}
  )
  Select-NightLocalRow (Get-WorkText 'Takip görevi için kaynak seç' 'Choose a follow-up source') $choices
}

function Open-RoboPrFollowup($Context,$Work,[bool]$Draft=$false,[string]$Recommendation='',$RecommendedSource=$null) {
  $pr=$Work.prStatus
  if (!$Draft -and ($script:RoboWorkJobs.ContainsKey($Context.key) -or $script:RoboPendingConflicts.ContainsKey($Context.key))) {return}
  if (!$Work.handoffId -or !$Work.turnId -or $pr.headSha -notmatch '^[a-f0-9]{40}$') {return}
  if ($Draft -and $script:RoboPendingConflicts.ContainsKey($Context.key)) {Close-RoboConflictCheck $Context.key}
  $origin=@('--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId)
  $saved=Invoke-WorkJson (Join-Path $HudRoot 'scripts/robo-work.mjs') (@('--mode','read-followup-draft','--repo',$Context.repo,'--issue',[string]$Context.number)+$origin)
  if (!$saved.ok) {Show-WorkDocument 'Robo' (Get-RoboFailureText $saved); return}
  if ($pr.state -in @('closed','merged')) {
    $body=if ($saved.draft.task) {(@($saved.draft.sourceCheck.message,$saved.draft.headSha,$saved.draft.task) | Where-Object {$_}) -join [Environment]::NewLine}
      else {Get-WorkText 'Bu işte kayıtlı takip taslağı yok.' 'There is no saved follow-up draft for this work.'}
    [void](Show-WorkDocument "PR #$($pr.number) · $(Get-WorkText 'Kayıtlı taslak' 'Saved draft')" $body)
    return
  }
  if ($saved.revision) {$origin+=@('--expected-draft-revision',$saved.revision)}
  $last=@($Work.followups | Where-Object operation | Select-Object -Last 1)[0]
  $unsent=$saved.draft.task -and (!$last -or (Get-NightTimestamp $saved.draft.updatedAt) -gt (Get-NightTimestamp $last.createdAt))
  if ($Recommendation.Trim()) {
    $choice=if ($unsent) {$saved.draft} else {@{task=$Recommendation.Trim();source=$RecommendedSource}}
    if ($unsent -and $RecommendedSource) {$draftNotice=Get-WorkText 'Daha önce kaydettiğin görev taslağı açıldı. Gönderilecek metni aşağıda düzenleyebilirsin.' 'Your previously saved task draft is open. You can edit the text below before sending.'}
  } else {
    $choice=Select-RoboPrFollowupSource $Context $pr $saved.draft
  }
  if (!$choice) {return}
  $draftHead=if ($choice.draftHead) {$choice.draftHead} else {$choice.headSha}
  $previousCheck=if ($draftHead) {$saved.draft.sourceCheck}
  $sourceChanged=$previousCheck.code -in @('SOURCE_CLEARED','SOURCE_CHANGED','SOURCE_HEAD_CHANGED','SOURCE_TARGET_CHANGED','SOURCE_PR_CLOSED')
  if ($draftHead -and ($draftHead -ne $pr.headSha -or $sourceChanged)) {
    $notice=@($previousCheck.message,(Get-WorkText "Kayıtlı taslak · $draftHead" "Saved draft · $draftHead"),
      (Get-WorkText "Karttaki PR commit’i · $($pr.headSha)" "PR commit on card · $($pr.headSha)"),'',$choice.task) -join [Environment]::NewLine
    if ($null -eq (Show-WorkDocument 'Robo' $notice (Get-WorkText 'Güncel kaynağı seç…' 'Choose current source…'))) {return}
    $sourceChoice=Select-RoboPrFollowupSource $Context $pr $null
    if (!$sourceChoice) {return}
    $choice=@{source=$sourceChoice.source;task=$choice.task;excerpt=$sourceChoice.label}
  }
  $task=$choice.task
  if ($choice.source) {
    $origin+=@('--source-json',($choice.source | ConvertTo-Json -Depth 3 -Compress))
    if ($choice.source.url -and !$task.Contains($choice.source.url)) {$task+="`n$($choice.source.url)"}
  }
  $title="PR #$($pr.number) · $($pr.branch) · $($pr.headSha.Substring(0,12))"
  $action=if ($Draft) {Get-WorkText 'Yerel taslağı kaydet' 'Save local draft'} else {Get-WorkText 'Aynı sohbete 1 mesaj gönder' 'Send 1 message to this chat'}
  $scopeNotice=if ($choice.source.kind -eq 'scope') {Get-WorkText 'Salt okunur kapsam sorusu. Robo dosyaları inceleyip yanıtlayacak.' 'Read-only scope question. Robo will inspect the files and reply.'}
    elseif ($draftNotice) {Get-WorkText 'Bu takip görevi Robo oturumunda yerel düzenlemelere izin verir. Yayın ayrı onay gerektirir.' 'This follow-up allows edits in the Robo session. Publication requires separate approval.'}
  $destination=@($draftNotice,$scopeNotice,$pr.url,"Robo · $($Work.targetLabel) · $($Work.targetId)","$($pr.branch) · $($pr.headSha)",$choice.excerpt,$previousCheck.message) | Where-Object {$_}
  $task=Show-WorkDocument $title $task $action $true ($destination -join [Environment]::NewLine)
  if (-not $task -or -not $task.Trim()) {return}
  if ($Draft) {Start-RoboWorkCommand $Context 'followup-draft' ($origin+@('--expected-sha',$pr.headSha,'--task-stdin')) $task.Trim(); return}
  Start-RoboWorkCommand $Context 'pr-followup' ($origin+@('--operation-id',[guid]::NewGuid().ToString(),'--expected-sha',$pr.headSha,'--task-stdin')) $task.Trim()
}

function Test-RoboTargetReview($Review,[string]$Target) {
  if (-not $Target -or $Review.targetId -cne $Target -or $Review.canRelease -isnot [bool]) {return $false}
  switch -CaseSensitive ($Review.state) {
    'blocked' {return ($Review.canRelease -and $Review.handoffId -and $Review.turnId)}
    'protected' {return (-not $Review.canRelease)}
    'available' {return (-not $Review.canRelease)}
    default {return $false}
  }
}

function Confirm-RoboTargetRelease($Context,$Draft) {
  $review=$Draft.review
  if ($review.state -cne 'blocked' -or -not $review.canRelease -or $review.targetId -cne $Draft.target -or -not $review.handoffId -or -not $review.turnId) {return}
  $title=Get-WorkText 'Önceki işin yerel takibini kapat' 'End local tracking for the previous task'
  $details=@()
  if ($review.previousIssue) {
    $details+=(Get-WorkText 'Önceki iş' 'Previous task') + " · $($review.previousRepo) #$($review.previousIssue)"
  }
  if ($review.previousTitle) {$details+=$review.previousTitle}
  $chat=if ($review.targetLabel -and $review.targetLabel -cne $review.targetId) {"$($review.targetLabel) ($($review.targetId))"} else {$review.targetId}
  $details+=(Get-WorkText 'Sohbet' 'Conversation') + " · $chat"
  $details+=(Get-WorkText 'Kayıt' 'Handoff') + " · $($review.handoffId)"
  $details+=(Get-WorkText 'Tur' 'Turn') + " · $($review.turnId)"
  $details+=(Get-WorkText 'Sıradaki iş' 'Next task') + " · $(Get-RoboContextLabel $Context)"
  $details+=Get-WorkText "HUD, önceki turun durumunu Chrome’daki sohbetten kontrol eder. Kapatma uygunsa HUD önceki turun yanıtını takip etmeyi bırakır. Yeni görevi göndermek için karttaki başlat düğmesini kullan." 'The HUD checks the previous turn in the Chrome conversation. If tracking can be closed, the HUD stops watching that turn. Use the start button on the card to send the new task.'
  if ($null -ne (Show-WorkDocument $title ($details -join [Environment]::NewLine) (Get-WorkText 'Yerel takibi kapat' 'End local tracking'))) {
    Start-RoboWorkCommand $Context 'release-target' @('--target',$review.targetId,'--expected-handoff-id',$review.handoffId,'--expected-turn-id',$review.turnId)
  }
}

function Get-RoboPrModeLabel($PrMode) {
  if ($PrMode -eq 'ready') { return Get-WorkText 'İncelemeye hazır PR' 'Ready for review' }
  return Get-WorkText 'Taslak PR' 'Draft PR'
}

function Show-RoboTakeoverMenu($Sender,$Context,$Work) {
  $menu=[Windows.Controls.ContextMenu]::new()
  $directMenu=[Windows.Controls.MenuItem]::new()
  $directMenu.Header=Get-WorkText 'Robo oturumundan doğrudan yayımla…' 'Publish directly from the Robo conversation…'
  $routes=if ($Work.managedPublication -or (-not $Work.candidate -and -not $Work.retryCandidate)) {@('operator-publish')} else {@('managed-prepare','operator-publish')}
  foreach ($route in $routes) {
    $direct=$route -eq 'operator-publish'
    $items=if ($direct) {,$directMenu.Items} else {,$menu.Items}
    $modes=if ($direct) {@('ready','draft')} else {@('draft')}
    foreach ($prMode in $modes) {
      $item=[Windows.Controls.MenuItem]::new()
      $item.Header=if ($direct) {Get-RoboPrModeLabel $prMode} else {Get-WorkText 'Taslak PR için doğrulanmış devir…' 'Prepare a verified draft PR…'}
      $item.Add_Click({
        $modeLabel=Get-RoboPrModeLabel $prMode
        if ($direct) {
          $explanation=Get-WorkText "Aynı Robo sohbetine operatör olarak yayın talimatını göndereceksiniz. @roboclaw-bot test edilen yama için dalı gönderebilir ve seçtiğiniz PR’ı açabilir." 'Send the publication instruction as the operator of this Robo conversation. This authorizes @roboclaw-bot to push the tested change and open the selected PR.'
          $action=Get-WorkText "Dal gönderimini ve PR açılmasını onayla" 'Approve branch push and opening the PR'
        } else {
          $explanation=Get-WorkText "Robo aynı sohbette test ettiği değişikliği yayın için hazırlayacak. Gerekiyorsa kendi fork’una aday dalı gönderir. PR’ı açmadan önce doğrulanan commit için ayrıca onay istenir." 'Robo will prepare the tested change in the same conversation. It may push a candidate branch to its fork. Opening the PR requires your approval of the verified commit.'
          $action=Get-WorkText "Yayın hazırlığını Robo’ya ver" 'Send publication preparation to Robo'
        }
        $body=@((Get-RoboContextLabel $Context), "$modeLabel · $($Work.repo) → $($Work.baseBranch)", $explanation) -join [Environment]::NewLine
        if ($null -ne (Show-WorkDocument $modeLabel $body $action)) {
          $arguments=@('--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId,'--pr-mode',$prMode)
          if ($direct) { $arguments+=@('--action','confirm') }
          Start-RoboWorkCommand $Context $route $arguments
        }
      }.GetNewClosure())
      [void]$items.Add($item)
    }
  }
  [void]$menu.Items.Add($directMenu)
  $Sender.ContextMenu=$menu; $menu.PlacementTarget=$Sender; $menu.IsOpen=$true
}

function Open-RoboPrLink($Context,$Work) {
  $title=Get-WorkText 'Mevcut Robo PR numarasını veya GitHub adresini girin' 'Enter the existing Robo PR number or GitHub URL'
  $suggestedUrl=if ($Work.operatorPublication.reportedPrUrl) {$Work.operatorPublication.reportedPrUrl} else {$Work.managedPublication.reportedPrUrl}
  $inputText=Show-WorkDocument $title ([string]$suggestedUrl) (Get-WorkText 'Doğrula ve bağla' 'Verify and link') $true
  if (-not $inputText) {return}
  $text=$inputText.Trim()
  $urlPattern='^https://github\.com/' + [regex]::Escape($Context.repo) + '/pull/([1-9][0-9]*)/?$'
  if ($text -match '^#?([1-9][0-9]*)$' -or $text -match $urlPattern) {
    $number=0
    if ([int]::TryParse($Matches[1],[ref]$number)) {
      Start-RoboWorkCommand $Context 'link-pr' @('--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId,'--pr-number',[string]$number)
      return
    }
  }
  Show-WorkDocument $title (Get-WorkText "$($Context.repo) deposundaki PR’ın numarasını veya tam adresini girin." "Enter a PR number or its full URL in $($Context.repo).")
}

function Open-RoboWorkPublication($Context,$Work,[string]$Action) {
  $params=@('--action',$Action,'--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId,'--expected-sha',$Work.candidate.sha)
  $intent=$Work.publicationIntent
  if ($intent -and $intent.action -ceq $Action -and $intent.approvalHash) {
    Start-RoboWorkCommand $Context 'publish' ($params+@('--approval-hash',$intent.approvalHash))
    return
  }
  Start-RoboWorkCommand $Context 'preview' $params '' @{action=$Action; sha=$Work.candidate.sha; arguments=$params}
}

function Start-RoboOwnedPrUpdate($Context,$Work,$Follow) {
  $turn=if ($Follow) {$Follow} else {$Work}
  $pr=$Work.prStatus
  $arguments=@('--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId,'--expected-sha',$turn.candidate.sha)
  if ($Follow) {$arguments+=@('--operation-id',$Follow.operation.id)}
  $request=@{action='update';arguments=$arguments;sha=$turn.candidate.sha;baseSha=$turn.baseSha;prNumber=$pr.number;fork=$pr.fork;branch=$pr.branch;diff=$turn.candidate.diff}
  Start-RoboWorkCommand $Context 'preview-pr-update' $arguments '' $request
}

function Confirm-RoboWorkPublication($Context,$Request,$Preview) {
  if ($Request.action -eq 'update') {
    if (!$Preview.approvalHash -or !$Preview.publisher -or !$Preview.fork -or !$Preview.branch -or
        $Preview.sha -cne $Request.sha -or $Preview.baseSha -cne $Request.baseSha -or $Preview.prNumber -ne $Request.prNumber -or
        $Preview.fork -ne $Request.fork -or $Preview.branch -cne $Request.branch) {
      throw (Get-WorkText 'PR dalı veya aday değişti. Kartı yenileyin.' 'The PR branch or candidate changed. Refresh the card.')
    }
    $body=@("PR #$($Preview.prNumber) · @$($Preview.publisher)", "$($Preview.fork):$($Preview.branch)", "$($Preview.baseSha) → $($Preview.sha)", $Preview.stat, '', $Request.diff) -join [Environment]::NewLine
    if ($null -ne (Show-WorkDocument (Get-RoboContextLabel $Context) $body (Get-WorkText "Bu yamayı PR dalıma gönder" 'Push this patch to my PR branch'))) {
      Start-RoboWorkCommand $Context 'publish-pr-update' ($Request.arguments+@('--approval-hash',$Preview.approvalHash))
    }
    return
  }
  if (-not $Preview.approvalHash -or $Preview.sha -cne $Request.sha -or $Preview.action -ne $Request.action -or
      $Preview.repo -ne $Context.repo -or -not $Preview.fork -or -not $Preview.branch) {
    throw (Get-WorkText 'Yayın önizlemesi seçilen işle eşleşmedi.' 'The publication preview does not match this work item.')
  }
  $details=@(Get-RoboContextLabel $Context)
  $details+="Commit  $($Preview.sha)"
  $details+=(Get-WorkText 'Gönderilecek dal' 'Head branch') + "  $($Preview.fork):$($Preview.branch)"
  if ($Request.action -eq 'push') {
    $approve=Get-WorkText 'Bu commit için push onayı ver' 'Approve push of this commit'
    $details+=$Preview.stat
  } else {
    if (-not $Preview.base -or -not $Preview.title -or -not $Preview.body) {throw (Get-WorkText 'PR önizlemesi eksik.' 'The PR preview is incomplete.')}
    $publisher=($Preview.fork -split '/')[0]
    $details+=(Get-WorkText "PR’ı açacak GitHub hesabı" 'GitHub account opening the PR') + "  @$publisher"
    $details+=(Get-WorkText 'Hedef dal' 'Base branch') + "  $($Preview.repo):$($Preview.base)"
    $details+=@('', $Preview.title, '', $Preview.body)
    $approve=Get-WorkText "@$publisher olarak taslak PR aç" "Open draft PR as @$publisher"
  }
  $approved=Show-WorkDocument (Get-RoboContextLabel $Context) ($details -join [Environment]::NewLine) $approve
  if ($null -ne $approved) {
    Start-RoboWorkCommand $Context 'publish' ($Request.arguments+@('--approval-hash',$Preview.approvalHash))
  }
}

function Update-RoboWorkJobs {
  $changed = $false
  foreach ($key in @($script:RoboWorkJobs.Keys)) {
    $job=$script:RoboWorkJobs[$key]
    if (-not $job.process.HasExited -or -not $job.output.IsCompleted -or -not $job.errors.IsCompleted) {continue}
    $script:RoboWorkJobs.Remove($key)
    $draft=$script:RoboWorkDrafts[$key]
    $result=$null
    $pending=$script:RoboPendingConflicts[$job.context.key]
    $conflictJob=$job.mode -eq 'pr-followup' -and $pending -and $job.operationId -ceq $pending.operationId
    try {
      $result=$job.output.GetAwaiter().GetResult() | ConvertFrom-Json -ErrorAction Stop
      if ($conflictJob -and $result.code -eq 'SOURCE_PENDING' -and $result.draftSaved -and $result.draftRevision) {
        $pending.retryCount++
        $delay=if ($pending.retryCount -eq 1) {20} else {45}
        $pending.retryAt=[DateTime]::UtcNow.AddSeconds($delay)
        $pending.revision=$result.draftRevision
        $changed=$true
        continue
      }
      if ($job.trackedConflict -and !$pending -and $result.code -in @('SOURCE_PENDING','SOURCE_WAIT_CANCELLED')) {$changed=$true; continue}
      if ($job.sourceHandoff -and $job.sourceTurn) {
        $blocked=if ($job.mode -eq 'pr-followup' -and $result.code -eq 'ROBO_CHAT_HELD') {$result.reuse}
          elseif ($result.ok -and $job.mode -in @('inspect-chat-blocker','verify-chat-blocker')) {$result.blocker}
        if ($blocked -and $blocked.state) {
          $script:RoboWorkBlockers[$job.context.key]=@{sourceHandoff=$job.sourceHandoff;sourceTurn=$job.sourceTurn;blocker=$blocked}
        } elseif ($job.mode -eq 'pr-followup' -and $result.ok) {$script:RoboWorkBlockers.Remove($job.context.key)}
      }
      if (-not $result.ok) {
        if ($draft -and $job.mode -in @('start','start-pr') -and $result.code -eq 'ROBO_CHAT_HELD') {
          $draft.canInspect=$true
          if ($result.reuse.state -in @('blocked','protected') -and (Test-RoboTargetReview $result.reuse $draft.target)) {
            $draft.review=$result.reuse
          }
        }
        $reason=Get-RoboFailureText $result $job.previousReview
        if ($result.draftSaved) {$reason+=' '+(Get-WorkText 'Düzenlediğin görev taslakta kayıtlı.' 'Your edited task is saved as a draft.')}
        throw $reason
      }
      if ($job.mode -in @('start','start-pr')) { $script:RoboWorkDrafts.Remove($key) }
      if ($job.mode -eq 'inspect-owned-pr') { Open-RoboOwnedPr $job.context $result }
      if ($job.mode -eq 'inspect-pr-scope') { Show-RoboPrScope $job.context $result }
      if ($job.mode -in @('inspect-turn','observe-turn')) {Show-WorkDocument (Get-RoboContextLabel $job.context) $result.answer}
      if ($job.mode -in @('inspect-target','release-target')) {
        $review=$result.reuse
        if (-not $draft -or -not (Test-RoboTargetReview $review $draft.target)) {
          throw (Get-WorkText 'Yerel kayıt seçilen sohbetle eşleşmedi. Tekrar kontrol edin.' 'The local record did not match the selected conversation. Check again.')
        }
        $draft.review=$review
      }
      if ($job.mode -eq 'operator-manual') {
        $prompt=$result.operatorPrompt
        if ($prompt -isnot [string] -or [string]::IsNullOrWhiteSpace($prompt)) {
          throw (Get-WorkText 'Kayıtlı yayın talimatı okunamadı. Karttan tekrar kopyalayabilirsiniz.' 'The saved publication instruction could not be read. Copy it again from the card.')
        }
        try {
          Set-Clipboard -Value $prompt -ErrorAction Stop
          $copied=$true
        } catch { $copied=$false }
        if ($copied) {
          Show-WorkDocument (Get-WorkText 'Yayın talimatı panoya kopyalandı' 'Publication instruction copied') (Get-WorkText "Karttaki kayıtlı Robo sohbetini açın. Talimatı daha önce göndermediyseniz sohbete yapıştırıp bir kez gönderin. Sonucu karttaki Yayın yanıtını kontrol et düğmesiyle izleyebilirsiniz." 'Open the saved Robo conversation from this card. If you have not sent the instruction yet, paste and send it once. Use Check publication reply to follow the result.')
        } else {
          Show-WorkDocument (Get-WorkText 'Panoya yazılamadı · Metni kopyalayıp kayıtlı Robo sohbetine bir kez gönderin' 'Clipboard unavailable · Copy the text and send once in the saved Robo conversation') $prompt
        }
      }
      if ($job.preview) {Confirm-RoboWorkPublication $job.context $job.preview $result.preview}
      if ($job.mode -eq 'chat') {
        $uri=$null
        if (-not [uri]::TryCreate([string]$result.sessionUrl,[UriKind]::Absolute,[ref]$uri) -or
            $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
          throw (Get-WorkText 'Kayıtlı Robo sohbetinin adresi doğrulanamadı.' 'Could not verify the saved Robo conversation address.')
        }
        Show-WorkDocument (Get-WorkText 'Kayıtlı Robo sohbetinin adresi' 'Saved Robo conversation address') $uri.AbsoluteUri
      }
    } catch { $script:RoboWorkErrors[$job.context.key]=@{context=$job.context; mode=$job.mode; code=$result.code; requestedAt=$job.requestedAt; message=$_.Exception.Message} }
    finally {
      $job.process.Dispose()
      if ($conflictJob -and !$pending.retryAt) {Close-RoboConflictCheck $job.context.key}
    }
    $changed = $true
  }
  foreach ($pending in @($script:RoboPendingConflicts.Values)) {
    if (!$pending.retryAt -or [datetime]::UtcNow -lt $pending.retryAt -or $script:RoboWorkJobs.ContainsKey($pending.context.key)) {continue}
    $argsForCheck=@($pending.arguments)
    $argsForCheck[[array]::IndexOf($argsForCheck,'--expected-draft-revision')+1]=$pending.revision
    $pending.retryAt=$null
    Start-RoboWorkCommand $pending.context 'pr-followup' ($argsForCheck+@('--resume-source-check')) $pending.task
  }
  $recordChanged = Test-RoboRecordChanges $script:RoboWorkWatch
  if ($changed -or $recordChanged) {Update-HudView}
}

function Add-RoboWorkSection($Pal, $Sessions = @(), [switch]$Overview) {
  $records=@{}
  $dir=Join-Path $StateDir 'robo-work'
  if (Test-Path -LiteralPath $dir) {
    foreach ($file in Get-ChildItem -LiteralPath $dir -File -Filter '*+*+*.json') {
      $work=Read-JsonFileSafe $file.FullName
      if (Test-WorkArchived 'robo' $work) { continue }
      $kind=if ($work.originKind -eq 'pull_request') {'pr'} else {'issue'}
      $ctx=New-RoboCardContext $work.repo $work.issueNumber $kind 0 $work.title $null
      if ($ctx -and $file.BaseName -ceq $ctx.key) {
        $records[$ctx.key]=@{key="robo/$($ctx.key)"; context=$ctx; work=$work; start=Get-HudWorkStart $work 'robo'}
      }
    }
  }
  foreach ($entry in @($script:RoboWorkJobs.Values) + @($script:RoboWorkErrors.Values) + @($script:RoboWorkDrafts.Values)) {
    if ($entry -and $entry.mode -ne 'inspect-owned-pr' -and -not $records.ContainsKey($entry.context.key)) {
      $records[$entry.context.key]=@{key="robo/$($entry.context.key)"; context=$entry.context; start=Get-HudWorkStart $entry 'robo'}
    }
  }
  $rows=@($records.Values) + @(Get-LocalWorkRows $Sessions)
  $rows=@($rows | Where-Object {
    $_.session -or -not (Test-WorkArchived 'robo' $(if ($_.work) {$_.work} else {$_.context}))
  })
  # A consultation may outlive the issue or PR card that originally housed it.
  foreach ($mark in $script:LifecycleItems.Values) {
    if ($mark.kind -ne 'consult' -or -not $mark.restoredAt) {continue}
    $issue=Get-LifecycleIssue $mark
    $file=$mark.repo.Replace('/','+')+'+'+$issue+'.json'
    $r=Read-JsonFileSafe (Join-Path $StateDir ('robo-consults/'+$file))
    if (-not $r -or $r.repo -ne $mark.repo -or $r.issueNumber -ne $issue -or
        ($mark.requestId -and $r.requestId -cne $mark.requestId) -or ($mark.handoffId -and $r.handoffId -cne $mark.handoffId)) {continue}
    $ctx=New-RoboCardContext $r.repo $r.issueNumber $r.kind $r.pr $r.title $r.sha
    if ($ctx) {$rows+=@{key="consult/$($ctx.key)";context=$ctx;consult=$r;start=(Get-HudWorkStart $r 'consult')}}
  }
  if ($script:NightHome) { Add-NightRows $rows $Pal; return }
  if (-not $rows.Count) {return}
  Add-SectionHeader ((Get-WorkText 'İŞ OTURUMLARI' 'WORK SESSIONS') + " ($($rows.Count))") $Pal.TileP2Fg
  foreach ($row in (Sort-HudWorkRows $rows)) {
    if ($Overview) {
      Add-RadarWorkLink $row $Pal
    } elseif ($row.session) {
      Add-LinkedSessionCard $row.session $Pal $null $CardsStack $row.start
    } elseif ($row.consult) {
      $card=[Windows.Controls.Border]::new()
      $card.Background=ConvertFrom-BrushHex $Pal.RowBg; $card.BorderBrush=ConvertFrom-BrushHex $Pal.RowBorder
      $card.BorderThickness=[Windows.Thickness]::new(1); $card.CornerRadius=[Windows.CornerRadius]::new(7)
      $card.Padding=[Windows.Thickness]::new(8,5,8,6); $card.Margin=[Windows.Thickness]::new(0,0,0,5)
      $stack=[Windows.Controls.StackPanel]::new(); $card.Child=$stack
      [void]$stack.Children.Add((New-ArchiveNote (Get-LifecycleTitle 'consult' $row.consult) $Pal.TitleFg))
      [void]$stack.Children.Add((New-ArchiveNote (Format-HudWorkStart $row.start) $Pal.SubFg))
      Add-RoboCardControls $stack $row.context $Pal $true
      [void]$CardsStack.Children.Add($card)
    } else {
      Add-RoboWorkCard $row.context $row.work $Pal $row.start
    }
  }
}

function Add-RoboWorkCard($Context,$Work,$Pal,$Start = (Get-HudWorkStart $Work 'robo'),[bool]$DetailSections=$false) {
  $border=[Windows.Controls.Border]::new()
  $border.Background=ConvertFrom-BrushHex $Pal.RowBg
  $border.BorderBrush=ConvertFrom-BrushHex $Pal.RowBorder
  $border.BorderThickness=[Windows.Thickness]::new(1); $border.CornerRadius=[Windows.CornerRadius]::new(8)
  $border.Padding=[Windows.Thickness]::new(9,6,9,6); $border.Margin=[Windows.Thickness]::new(0,0,0,5)
  $stack=[Windows.Controls.StackPanel]::new(); $border.Child=$stack
  [Windows.Automation.AutomationProperties]::SetAutomationId($border,"RoboWorkCard-$($Context.key)")
  $sectionState=@{last=''}
  function Note([string]$text,$color) {
    if (-not $text) {return}
    if ($DetailSections -and $sectionTitle -and $sectionState.last -ne $sectionTitle) {
      Add-WorkDetailHeading $stack $sectionTitle $Pal
      $sectionState.last=$sectionTitle
    }
    $label=[Windows.Controls.TextBlock]::new(); $label.Text=$text; $label.TextWrapping='Wrap'
    $label.Foreground=ConvertFrom-BrushHex $color; [void]$stack.Children.Add($label)
  }
  $phase=switch ($Work.phase) {
    'review' {Get-WorkText 'İncelemeye hazır' 'Ready for review'}
    'pending' {Get-RoboPendingText $Work}
    'pushed' {Get-WorkText 'Dal gönderildi' 'Branch pushed'}
    'published' {if ($Work.originKind -eq 'pull_request') {Get-WorkText 'PR dalı güncellendi' 'PR branch updated'} else {Get-WorkText 'Taslak PR açıldı' 'Draft PR opened'}}
    'answered' {Get-WorkText 'Robo yanıtı hazır' 'Robo reply available'}
    'closed' {Get-WorkText 'Aday yayımlanmadan kapatıldı' 'Candidate closed without publishing'}
    'uncertain' {Get-WorkText 'Gönderim veya sonuç belirsiz' 'Delivery or outcome uncertain'}
    'failed' {
      if ($Work.dispatchState -eq 'aborted') {Get-WorkText 'Tur takibi kapalı' 'Turn tracking closed'}
      else {Get-WorkText 'İş tamamlanamadı' 'Work failed'}
    }
    'blocked' {Get-WorkText 'Robo işinde engel var' 'Robo work blocked'}
  }
  $approvedAction = if ($Work.publicationIntent.approvalHash) { $Work.publicationIntent.action }
  $pr=$Work.prStatus
  $prNumber=if ($pr) {$pr.number} else {$Work.publication.prNumber}
  $prUrl=if ($pr) {$pr.url} else {$Work.publication.prUrl}
  $expectedPrUrl="https://github.com/$($Context.repo)/pull/$prNumber"
  $canOpenPr=([string]$prNumber -match '^[1-9]\d*$' -and $prUrl -eq $expectedPrUrl)
  $owned=$Work.originKind -eq 'pull_request'
  $message=if ($Work.phase -ne 'pending') { $Work.message }
  $managed=$Work.managedPublication
  $operator=$Work.operatorPublication
  if ($operator) {
    $phase=switch ($operator.phase) {
      'prepared' {Get-WorkText 'Operatör talimatı iletilmeyi bekliyor' 'Operator instruction awaiting delivery'}
      'manual' {Get-WorkText 'Talimatı operatör gönderecek' 'Operator will send the instruction'}
      'uncertain' {Get-WorkText 'Operatör talimatının sonucu belirsiz' 'Operator publication outcome uncertain'}
      'reported' {Get-WorkText 'Bildirilen PR doğrulama bekliyor' 'Reported PR awaiting verification'}
      'published' {Get-WorkText 'Robo PR açtı' 'Robo opened a PR'}
      default {Get-WorkText 'Robo yayın talimatı izleniyor' 'Tracking the Robo publication instruction'}
    }
    $message=$operator.message
  } elseif ($managed) {
    $phase=switch ($managed.phase) {
      'gate' {Get-WorkText 'Robo PR açma onayını bekliyor' 'Awaiting approval to open PR'}
      'reported' {Get-WorkText 'Bildirilen PR doğrulama bekliyor' 'Reported PR awaiting verification'}
      'blocked' {Get-WorkText 'Robo yayınında engel var' 'Robo publication blocked'}
      'uncertain' {Get-WorkText 'Robo yayın sonucu belirsiz' 'Robo publication outcome uncertain'}
      default {Get-WorkText 'Robo yayın devri sürüyor' 'Robo publication in progress'}
    }
    $message=$managed.message
  } elseif ($Work.retryCandidate -and $Work.phase -eq 'blocked') {
    if ($message -match 'unresolved deltas|invalid index-pack|missing blob') {
      $message=Get-WorkText "HUD yerel Git kopyasında adayın tüm nesnelerini okuyamadı. Adayı yeniden doğrulayabilir veya yayını aynı Robo sohbetine devredebilirsiniz." 'The local Git cache is missing candidate objects. Retry verification or transfer publication to the same Robo conversation.'
    }
  }
  if ($pr -and $canOpenPr -and (!$owned -or $pr.state -ne 'open')) {
    $phase=switch ($pr.state) {
      'merged' {Get-WorkText 'PR birleştirildi' 'PR merged'}
      'closed' {Get-WorkText 'PR kapalı' 'PR closed'}
      'open' {if ($pr.draft) {Get-WorkText 'Taslak PR' 'Draft PR'} else {Get-WorkText 'PR açık' 'PR open'}}
      default {Get-WorkText 'PR durumu bilinmiyor' 'PR status unknown'}
    }
    $message=$null
  }
  switch ($approvedAction) {
    'push' {
      $phase=Get-WorkText 'Push onayı alındı' 'Push approved'
      $message=Get-WorkText 'Onaylanan commit henüz fork dalında doğrulanmadı.' 'The approved commit has yet to be verified on the fork branch.'
    }
    'pr' {
      $phase=Get-WorkText 'PR onayı alındı' 'PR approved'
      $message=Get-WorkText 'Onaylanan taslak PR henüz doğrulanmadı.' 'The approved draft PR has yet to be verified.'
    }
  }
  $follow=@($Work.followups | Where-Object {$_}) | Select-Object -Last 1
  if ($DetailSections -and $follow) {
    $sectionTitle=if ($follow.summary) {Get-WorkText 'Son Robo yanıtı' 'Latest Robo reply'} else {Get-WorkText 'Son turun durumu' 'Latest turn status'}
    Note $follow.summary $Pal.TitleFg
    if ($follow.message -ne $follow.summary) {Note $follow.message $Pal.SubFg}
  }
  $sectionTitle=if ($follow) {Get-WorkText 'İlk tur kaydı' 'Initial turn record'} else {Get-WorkText 'İş kaydı' 'Work record'}
  $targetLabel = if ($Work.targetLabel) { $Work.targetLabel } else { $Work.targetId }
  $targetLabel = $targetLabel -replace '^Robo(?:\s*·\s*|$)', ''
  Note ((@((Get-RoboContextLabel $Context),'Robo',$targetLabel,$phase) | Where-Object { $_ }) -join ' · ') $Pal.TileCandFg
  Note (Format-HudWorkStart $Start) $Pal.SubFg
  Note $Work.title $Pal.TitleFg
  $guidance=Get-RoboPrGuidance $Work
  if ($guidance.stage -eq 'published') {
    Note $guidance.history $Pal.TitleFg
    Note $guidance.current $Pal.SubFg
  } elseif (!(Get-RoboLocalVerificationTurn $Work $pr.headSha)) {Note $Work.summary $Pal.TitleFg}
  Note $message $Pal.SubFg
  $transfer=if ($operator) {$operator} else {$managed}
  if ($transfer -and -not $pr) {
    Note ("@roboclaw-bot · " + (Get-RoboPrModeLabel $transfer.prMode) + " · $($Work.repo) → $($Work.baseBranch)") $Pal.SubFg
    if (-not $operator -and $managed.phase -eq 'gate' -and $managed.observedHeadSha) {
      Note ((Get-WorkText 'Doğrulanan commit' 'Verified commit') + " · $($managed.observedHeadSha)") $Pal.TitleFg
      if ($managed.prMode -eq 'ready') {
        Note (Get-WorkText 'Bu yayın aşaması yalnızca taslak PR açabiliyor. Kayıtlı tercih incelemeye hazır PR.' 'This publication stage supports draft PRs only. The saved request is for a ready PR.') $Pal.AccentFail
      }
    }
  }
  $sectionTitle=Get-WorkText 'İlk aday yama' 'Initial candidate patch'
  if ($Work.candidate.sha) {
    Note ((Get-WorkText 'Robo tarafından hazırlanan, yerelde doğrulanan aday' 'Prepared by Robo and verified locally') + "  $($Work.candidate.sha)") $Pal.TitleFg
    Note ((Get-WorkText 'Değişen dosyalar' 'Changed files') + ' · ' + (@($Work.candidate.files) -join ', ')) $Pal.SubFg
    if ($guidance -and $guidance.stage -ne 'published') {Note $guidance.current $Pal.SubFg}
  }
  $sectionTitle=Get-WorkText 'PR ve yayın durumu' 'PR and publication status'
  if ($canOpenPr) {
    $prLine="PR #$prNumber"
    if ($pr.author) { $prLine+=" · @$($pr.author)" }
    if ($pr.base) { $prLine+=" · $($pr.base)" }
    if ($pr.headSha -match '^[a-f0-9]{40}$') { $prLine+=" · $($pr.headSha.Substring(0,12))" }
    Note $prLine $Pal.TitleFg
    if ($pr.state -eq 'open') {
      if ($null -eq $pr.mergeable) {
        Note (Get-WorkText 'Hedef dalla çakışma durumu henüz bilinmiyor.' 'Merge conflicts with the base branch are not yet known.') $Pal.SubFg
      } elseif ($pr.mergeable) {
        Note (Get-WorkText 'Hedef dalla çakışma yok.' 'No merge conflicts with the base branch.') $Pal.SubFg
      } else {
        Note (Get-WorkText 'Hedef dalla çakışma var.' 'Merge conflicts with the base branch.') $Pal.AccentFail
      }
    }
    if ($guidance.stage -ne 'published') {
      if ($true -eq $pr.approvedPatch) {
        $count=if ($pr.roboProof) {$pr.roboProof.files.Count} else {$pr.patchProof.files.Count}
        Note (Get-WorkText "GitHub PR farkı onaylanan $count dosyalık yamayla birebir aynı." "The GitHub PR diff exactly matches the approved $count-file patch.") $Pal.TitleFg
        if ($false -eq $pr.approvedTree) {
          Note (Get-WorkText "Depo ağacı ilk onaylanan commit’ten farklı." 'The repository tree differs from the originally approved commit.') $Pal.SubFg
        }
      } elseif ($false -eq $pr.approvedPatch) {
        Note (Get-WorkText 'Güncel PR farkı için onaylanan yama yeniden doğrulanmalı.' 'The approved patch needs verification against the current PR diff.') $Pal.AccentFail
      } elseif ($true -eq $pr.approvedTree) {
        Note (Get-WorkText 'PR dalının dosya ağacı onaylanan commit ile birebir aynı.' 'The PR head tree matches the approved commit exactly.') $Pal.SubFg
      } elseif ($false -eq $pr.approvedTree) {
        Note (Get-WorkText 'PR dosyaları onaylanan içerikten farklı.' 'PR files differ from the approved commit.') $Pal.AccentFail
      } elseif (!$owned -and $pr -and $false -eq $pr.approvedHead) {
        Note (Get-WorkText "PR dalındaki commit onaylanan commit’ten farklı." 'The PR head differs from the approved commit.') $Pal.AccentFail
      }
      if (!$owned -and $null -ne $pr.changedFiles -and $Work.candidate.files -is [array] -and $pr.changedFiles -ne $Work.candidate.files.Count) {
        $githubCount=$pr.changedFiles
        $candidateCount=$Work.candidate.files.Count
        Note (Get-WorkText "GitHub PR karşılaştırmasında $githubCount dosya değişmiş görünüyor. Onaylanan değişiklik $candidateCount dosyaydı." "GitHub shows $githubCount changed files in the PR. The approved change covered $candidateCount files.") $Pal.AccentFail
      }
    }
  } elseif ($Work.prCheckedAt -and -not $pr -and $Work.phase -eq 'pushed') {
    Note (Get-WorkText 'Bu dal için PR bulunmadı.' 'No PR found for this branch.') $Pal.SubFg
  }
  $checked=if ($pr.checkedAt) {$pr.checkedAt} else {$Work.prCheckedAt}
  $timestamp=[datetimeoffset]::MinValue
  if ($checked -is [datetime] -or $checked -is [datetimeoffset]) { $timestamp=[datetimeoffset]$checked }
  elseif ($checked) { [void][datetimeoffset]::TryParse([string]$checked,[ref]$timestamp) }
  if ($timestamp -gt [datetimeoffset]::MinValue) {
    Note ((Get-WorkText 'Son PR kontrolü' 'Last PR check') + " · " + $timestamp.ToLocalTime().ToString('g')) $Pal.SubFg
  }
  $sectionTitle=Get-WorkText 'İşlem durumu' 'Operation status'
  $job=$script:RoboWorkJobs[$Context.key]
  $busy=$null -ne $job
  Set-RoboRecordWatch $script:RoboWorkWatch $Context 'robo-work' ($job.mode -in @('start','revise','resume','managed-prepare','managed-authorize','managed-resume','managed-status','link-pr','operator-publish','operator-observe','operator-manual') -or $Work.phase -in @('pending','uncertain') -or ($transfer -and -not $pr))
  $failure=$script:RoboWorkErrors[$Context.key]
  $draft=if (-not $Work) {$script:RoboWorkDrafts[$Context.key]}
  if ($busy) {
    $progress=switch ($job.mode) {
      'pr-followup' {
        $checking=Get-RoboFollowupPreflightText $Context $Work
        if ($checking) {$checking} else {Get-WorkText 'Takip görevinin gönderimi ve yanıtı izleniyor…' 'Tracking delivery and reply…'}
      }
      'pr-status' {Get-WorkText 'GitHub PR durumu kontrol ediliyor…' 'Checking GitHub PR status…'}
      'start-pr' {Get-WorkText "PR doğrulanıyor ve görev Robo’ya iletiliyor…" 'Verifying the PR and sending the task to Robo…'}
      'preview-pr-update' {Get-WorkText 'Dal güncellemesinin önizlemesi hazırlanıyor…' 'Preparing branch update preview…'}
      'publish-pr-update' {Get-WorkText 'Onaylanan yama PR dalına gönderiliyor…' 'Publishing the approved patch to the PR branch…'}
      'link-pr' {Get-WorkText 'GitHub yazarı, dosya farkı ve Git ağacı doğrulanıyor…' 'Verifying GitHub author, PR diff and Git tree…'}
      'managed-prepare' {Get-WorkText "Yayın hazırlığı Robo’ya iletiliyor…" 'Sending publication preparation to Robo…'}
      'managed-authorize' {Get-WorkText "Onaylanan PR talebi Robo’ya iletiliyor…" 'Sending the approved PR request to Robo…'}
      'managed-resume' {Get-WorkText 'Kayıtlı yayın turuna bağlanılıyor…' 'Reconnecting to the saved publication turn…'}
      'managed-status' {Get-WorkText 'Yayın kaydı okunuyor…' 'Reading saved publication status…'}
      'operator-publish' {Get-WorkText 'Onaylanan yayın talimatı Robo sohbetine iletiliyor…' 'Sending the approved publication instruction to Robo…'}
      'operator-observe' {Get-WorkText 'Robo sohbetinde yayın yanıtı kontrol ediliyor…' 'Checking for the publication reply in the Robo conversation…'}
      'operator-manual' {Get-WorkText 'Kayıtlı yayın talimatı kopyalanıyor…' 'Copying the saved publication instruction…'}
      'inspect-target' {Get-WorkText 'Sohbetin yerel takip kaydı okunuyor…' 'Reading local tracking for this conversation…'}
      'inspect-chat-blocker' {Get-WorkText 'Sohbete bağlı tur kontrol ediliyor…' 'Checking the turn linked to the conversation…'}
      'verify-chat-blocker' {Get-WorkText 'Kaydedilmiş yanıt doğrulanıyor…' 'Verifying saved reply…'}
      'release-target' {Get-WorkText 'Önceki işin yerel takibi kapatılıyor…' 'Ending local tracking for the previous task…'}
      'open-chat' {Get-WorkText 'Kayıtlı Robo sohbeti açılıyor…' 'Opening the saved Robo conversation…'}
      'preview' {Get-WorkText 'Yayın önizlemesi hazırlanıyor…' 'Preparing publication preview…'}
      'publish' {
        if ($job.action -eq 'push') {Get-WorkText 'Fork dalı kontrol ediliyor ve onaylanan commit gönderiliyor…' 'Checking the fork branch and delivering the approved commit…'}
        else {Get-WorkText 'Onaylanan taslak PR işlemi tamamlanıyor…' 'Completing the approved draft PR…'}
      }
      default {Get-WorkText 'İşlem sürüyor…' 'Working…'}
    }
    Note $progress $Pal.SubFg
  }
  $blocker=Get-RoboWorkBlocker $Context $Work
  if ($failure -and $failure.message -ne $blocker.message) { Note $failure.message $Pal.AccentFail }
  if ($blocker) {
    if ($blocker.state -ne 'available') {
      Note ((Get-WorkText 'Sohbeti bekleten tur' 'Turn holding the conversation')+' · '+$blocker.previousTitle) $Pal.TitleFg
      if ($blocker.savedReply) {Note (Get-WorkText 'Yanıt köprüde kayıtlı.' 'The bridge has the reply on record.') $Pal.SubFg}
    }
    Note $blocker.message $(if ($blocker.state -eq 'available') {$Pal.SubFg} else {$Pal.AccentFail})
    if ($blocker.verificationError) {Note $blocker.verificationError $Pal.AccentFail}
  }
  if ($draft -and -not $busy) {
    $review=$draft.review
    if ($review.previousIssue) {
      Note ((Get-WorkText 'Önceki iş' 'Previous task') + " · $($review.previousRepo) #$($review.previousIssue)") $Pal.SubFg
    }
    $chat=if ($review.targetLabel -and $review.targetLabel -cne $draft.target) {$review.targetLabel} elseif (-not $review.previousIssue) {$draft.target}
    if ($chat) {Note ((Get-WorkText 'Seçilen sohbet' 'Selected conversation') + " · $chat") $Pal.SubFg}
    if ($draft.review.state -eq 'available') {
      Note (Get-WorkText 'Sohbet yeni görev için hazır. Göndermek istediğinde görevi başlat.' 'The conversation is ready. Start the task when you want to send it.') $Pal.TitleFg
      if ($review.cardUpdated -eq $false -and $review.message) {Note $review.message $Pal.AccentFail}
    } elseif ($review.message -and $review.message -cne $failure.message) { Note $review.message $Pal.SubFg }
  }
  if ($Work.publicationError.message -and $Work.publicationError.message -ne $failure.message -and -not $busy) {
    Note $Work.publicationError.message $Pal.AccentFail
  }
  $bar=[Windows.Controls.WrapPanel]::new(); [void]$stack.Children.Add($bar)
  if ($Work) { Add-LifecycleMenuButton $bar 'robo' $Work $Pal }
  function Button($label,$suffix,$handler,$tooltip=$null,[bool]$allowBusy=$false) {
    $btn=New-WorkButton $label $handler $Pal
    [Windows.Automation.AutomationProperties]::SetAutomationId($btn,"RoboWork$suffix-$($Context.key)")
    if ($tooltip) { $btn.ToolTip = $tooltip }
    $btn.IsEnabled=$allowBusy -or -not $busy; [void]$bar.Children.Add($btn)
  }
  if ($script:RoboPendingConflicts[$Context.key] -and (Get-RoboFollowupPreflightText $Context $Work)) {
    Button (Get-WorkText 'Bekleyen gönderimi iptal et' 'Cancel pending delivery') 'CancelConflict' {
      Close-RoboConflictCheck $Context.key
      Update-HudView
    }.GetNewClosure() (Get-WorkText 'Görev metni taslakta kalır.' 'The task text stays in the draft.') $true
  }
  if ($Work.candidate.diff) {
    Button (Get-WorkText 'Değişiklikleri göster' 'View changes') 'Diff' { Show-WorkDocument (Get-RoboContextLabel $Context) $Work.candidate.diff }.GetNewClosure()
  }
  if ($Work.targetId -and $Work.handoffId) {
    Button (Get-WorkText 'Robo sohbetini aç' 'Open Robo conversation') 'Chat' {
      Start-RoboWorkCommand $Context 'open-chat' @('--expected-handoff-id',$Work.handoffId)
    }.GetNewClosure()
    Button (Get-WorkText 'Sohbet adresini göster' 'Show conversation address') 'ChatUrl' {
      Start-RoboWorkCommand $Context 'chat' @('--expected-handoff-id',$Work.handoffId)
    }.GetNewClosure() (Get-WorkText 'Kayıtlı URL · 0 mesaj' 'Saved URL · 0 messages')
  }
  if ($canOpenPr) {
    Button (Get-WorkText "PR #$prNumber aç" "Open PR #$prNumber") 'OpenPr' {
      Start-Process -FilePath $expectedPrUrl -ErrorAction Stop
    }.GetNewClosure()
  }
  if (($Work.publication.pushed -or $pr.roboProof -or $owned) -and $Work.handoffId) {
    Button (Get-WorkText 'PR durumunu yenile' 'Refresh PR status') 'PrStatus' {
      Start-RoboWorkCommand $Context 'pr-status' @('--expected-handoff-id',$Work.handoffId)
    }.GetNewClosure()
  }
  $origin=@('--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId)
  if ($canOpenPr -and $Work.targetId -and $Work.handoffId -and $Work.turnId) {
    Button (Get-WorkText 'Sohbete bağlı turu kontrol et' 'Check the turn linked to this chat') 'InspectChatBlocker' {
      Inspect-RoboChatBlocker $Context $Work
    }.GetNewClosure() (Get-WorkText 'Köprü kaydı · 0 mesaj' 'Bridge record · 0 messages')
    if ($blocker.reply) {
      Button (Get-WorkText 'Bekleyen turun yanıtını oku' 'Read the pending reply') 'BlockerReply' {
        [void](Show-WorkDocument $blocker.previousTitle $blocker.reply)
      }.GetNewClosure() (Get-WorkText 'Kayıtlı yanıt · 0 mesaj' 'Saved reply · 0 messages') $true
    }
    if ($blocker.canVerify -and $blocker.handoffId -and $blocker.turnId) {
      Button (Get-WorkText 'Kaydedilmiş yanıtı doğrula…' 'Verify saved reply…') 'VerifyChatBlocker' {
        Confirm-RoboBlockerVerification $Context $Work $blocker
      }.GetNewClosure() (Get-WorkText 'Aynı tur · 0 mesaj' 'Same turn · 0 messages')
    }
  }
  if ($Work.operation.id -or ($Work.handoffId -and $Work.turnId)) {
    $inspectArgs=if ($Work.handoffId -and $Work.turnId) {$origin} else {@('--operation-id',$Work.operation.id)}
    Button (Get-WorkText 'Kayıtlı turu incele' 'Inspect saved turn') 'Inspect' {
      Start-RoboWorkCommand $Context 'inspect-turn' $inspectArgs
    }.GetNewClosure() (Get-WorkText 'Yerel kayıt · Chrome kapalı · 0 mesaj' 'Local record · no Chrome · 0 messages') $true
    if ($Work.handoffId -and $Work.turnId -and ($Work.phase -in @('pending','uncertain') -or $follow.phase -in @('pending','uncertain','publishing'))) {
      Button (Get-WorkText 'Yanıtı sohbetten izle' 'Observe reply in chat') 'Observe' {
        Start-RoboWorkCommand $Context 'observe-turn' $origin
      }.GetNewClosure() (Get-WorkText 'Chrome açabilir · 0 mesaj' 'May open Chrome · 0 messages')
    }
  }
  $boundAuthor=if ($owned) {$Work.prBinding.authorId -and $pr.authorId -eq $Work.prBinding.authorId -and $pr.author -eq $Work.prBinding.author}
    else {$pr.author -eq 'roboclaw-bot' -and $pr.authorId -eq 309084314}
  if ($canOpenPr -and $pr.state -in @('closed','merged') -and $Work.turnId -and $Work.handoffId) {
    Button (Get-WorkText 'Kayıtlı takip taslağını göster' 'View saved follow-up draft') 'FollowupDraft' {
      Open-RoboPrFollowup $Context $Work $true
    }.GetNewClosure()
  }
  if ($canOpenPr -and $pr.state -eq 'open' -and $pr.headSha -match '^[a-f0-9]{40}$' -and $boundAuthor -and $Work.turnId -and $Work.handoffId) {
    if ($owned -and !$follow -and $Work.phase -eq 'review' -and $Work.candidate.sha) {
      Button (Get-WorkText 'PR dalıma gönderimi incele' 'Review update to my PR branch') 'OwnedUpdate' {
        Start-RoboOwnedPrUpdate $Context $Work $null
      }.GetNewClosure()
      Button (Get-WorkText 'Adayı yayımlamadan kapat…' 'Close candidate without publishing…') 'OwnedClose' {
        if ($null -ne (Show-WorkDocument "PR #$prNumber" $Work.candidate.sha (Get-WorkText 'Adayı kapat' 'Close candidate'))) {
          Start-RoboWorkCommand $Context 'close-pr-candidate' ($origin+@('--expected-sha',$Work.candidate.sha))
        }
      }.GetNewClosure()
    }
    Button (Get-WorkText 'Takip taslağını düzenle' 'Edit follow-up draft') 'FollowupDraft' {
      Open-RoboPrFollowup $Context $Work $true
    }.GetNewClosure() (Get-WorkText 'Yalnızca bu bilgisayara kaydeder · 0 mesaj' 'Saves locally · 0 messages') $true
    if ((Test-RoboRootFollowupReady $Work) -and (Test-RoboFollowupReady $follow)) {
      Button (Get-WorkText 'Aynı Robo sohbetinde takip et' 'Follow up in same Robo chat') 'Followup' {
        $source=if ($guidance.action -eq 'inspect-patch') {@{kind='scope';sourceId=$pr.roboProof.verifiedHeadSha;revision=$pr.headSha;url=$pr.url}}
        Open-RoboPrFollowup $Context $Work -Recommendation ([string]$guidance.task) -RecommendedSource $source
      }.GetNewClosure() (Get-WorkText 'Önizlemeden sonra 1 mesaj · Dal gönderimi ayrıca onaylanır' '1 message after preview · push requires separate approval')
    }
    if ($follow) {
      $sectionTitle=Get-WorkText 'Yerel doğrulama' 'Local verification'
      $needsLocal=Get-RoboLocalVerificationTurn $Work $pr.headSha
      $verification=Get-RoboLocalVerificationRecord $needsLocal
      if ($verification) {
        if (Test-RoboLintCorrection $needsLocal $verification) {
          Button (Get-WorkText 'Aynı Robo sohbetinde takip et' 'Follow up in same Robo chat') 'LintFollowup' {
            Start-RoboVerificationRead $Context $Work $needsLocal 'lint-preview' '' $true
          }.GetNewClosure() (Get-WorkText 'Lint düzeltmesini önizle' 'Preview lint correction')
        }
        Note (Get-RoboLocalVerificationEvent $verification) $Pal.TitleFg
        if ($verification.independentTestRun.candidateSha -and $verification.independentTestRun.candidateSha -ceq $needsLocal.reportedCandidateSha) {
          Button (Get-WorkText 'Yerel test raporunu aç' 'View local test report') 'LocalTestReport' {
            Open-RoboLocalVerification $Context $Work
          }.GetNewClosure()
        }
        if ($verification.summary) {Note ((Get-WorkText 'Yerel ajan raporu' 'Local agent report')+' · '+$verification.summary) $Pal.TitleFg}
        if ($verification.message -and $verification.message -ne $verification.summary) {Note $verification.message $Pal.SubFg}
        if ($verification.phase -eq 'blocked' -and (Get-RoboLocalVerificationRetryStamp $verification)) {Note (Get-WorkText 'Yerel ajana görev ulaşmadı. Yeniden hazırlayıp hedefi onaylayabilirsin.' 'The local agent was never contacted. Prepare the task again and confirm the target.') $Pal.TitleFg}
      } elseif ($needsLocal -and !$needsLocal.localVerification) {
        $reported=$needsLocal.reportedCandidateSha.Substring(0,8)
        $base=$needsLocal.baseSha.Substring(0,8)
        Note (Get-WorkText "Robo’nun bildirdiği aday $reported yerel doğrulama bekliyor. Son kontrolde PR dalı hâlâ $base üzerindeydi." "Candidate $reported reported by Robo awaits local verification. The PR branch was still at $base at the last check.") $Pal.TitleFg
      }
      $sectionTitle=Get-WorkText "Robo’ya gönderilen görev" 'Task sent to Robo'
      if ($follow.operation.task) {Note ("PR #$prNumber · " + $follow.operation.task) $Pal.TitleFg}
      if (!$DetailSections) {
        Note $follow.summary $Pal.TitleFg
        Note $follow.message $Pal.SubFg
      }
      $track=$origin+@('--operation-id',$follow.operation.id)
      $publication=$follow.managedPublication
      $candidateHead=if ($owned) {$follow.candidate.sha} else {$publication.sourceSha}
      $evidence=@("PR #$prNumber · $($pr.branch)","$($follow.baseSha) → $candidateHead","Git tree · $($follow.candidate.treeSha)",$follow.candidate.stat,(@($follow.candidate.files) -join ', '))
      foreach ($test in @($follow.checks | Where-Object command)) {$evidence+=("$($test.command) · exit $($test.exitCode) · $($test.environment)")}
      if ($follow.candidate.diff) {
        Button (Get-WorkText 'Takip yamasını ve testleri göster' 'View follow-up patch and tests') 'FollowupDiff' {
          Show-WorkDocument "PR #$prNumber" (($evidence+@('',$follow.candidate.diff)) -join [Environment]::NewLine)
        }.GetNewClosure() (Get-WorkText 'Yerel kayıt · 0 mesaj' 'Local record · 0 messages') $true
      }
      if ($owned -and $follow.phase -eq 'review' -and $follow.candidate.sha) {
        Button (Get-WorkText 'PR dalıma gönderimi incele' 'Review update to my PR branch') 'OwnedUpdate' {
          Start-RoboOwnedPrUpdate $Context $Work $follow
        }.GetNewClosure()
      } elseif (!$owned -and $follow.phase -eq 'review' -and $follow.candidate -and -not $publication) {
        Button (Get-WorkText 'Dal güncellemesini hazırla' 'Prepare branch update') 'FollowupPrepare' {
          if ($null -ne (Show-WorkDocument "PR #$prNumber" ($evidence -join [Environment]::NewLine) (Get-WorkText "Robo’ya hazırlık talimatı gönder" 'Send preparation to Robo'))) {
            Start-RoboWorkCommand $Context 'followup-prepare' ($track+@('--expected-sha',$follow.candidate.sha))
          }
        }.GetNewClosure() (Get-WorkText "Robo commit’i doğrular · 1 mesaj · Push yapılmaz" 'Verifies the commit · 1 message · no push')
      }
      if (!$owned -and $publication.phase -eq 'gate') {
        Button (Get-WorkText 'Mevcut PR dalını güncelle' 'Update this PR branch') 'FollowupAuthorize' {
          if ($null -ne (Show-WorkDocument "PR #$prNumber · @roboclaw-bot" (($evidence+@('',$follow.candidate.diff)) -join [Environment]::NewLine) (Get-WorkText 'Bu dal ve yamaya onay ver' 'Authorize this branch and patch'))) {
            Start-RoboWorkCommand $Context 'followup-authorize' ($track+@('--action','confirm','--expected-sha',$publication.sourceSha,'--expected-managed-turn-id',$publication.turnId))
          }
        }.GetNewClosure() (Get-WorkText '1 yayın onayı · Yalnızca bu açık PR dalı' '1 publication approval · only this open PR branch')
      }
      if (!(Test-RoboFollowupReady $follow)) {
        Button (Get-WorkText 'Takip durumunu kontrol et' 'Check follow-up status') 'FollowupCheck' {
          Start-RoboWorkCommand $Context 'followup-check' $track
        }.GetNewClosure() (Get-WorkText 'GitHub ve yerel kayıt · 0 mesaj' 'GitHub and local record · 0 messages')
        if ($follow.phase -in @('pending','uncertain','blocked','publishing') -and $publication.phase -ne 'gate') {
          Button (Get-WorkText 'Kayıtlı takip turunu sürdür' 'Resume saved follow-up turn') 'FollowupRecover' {
            if ($null -ne (Show-WorkDocument "PR #$prNumber" $follow.operation.task (Get-WorkText 'Aynı turu sürdür' 'Resume this turn'))) {
              $argsForTurn=$track
              if ($publication.turnId) {$argsForTurn+=@('--expected-managed-turn-id',$publication.turnId)}
              Start-RoboWorkCommand $Context 'followup-recover' $argsForTurn
            }
          }.GetNewClosure() (Get-WorkText 'Sohbeti kontrol eder · Hazır gönderim varsa 1 mesaj' 'Checks chat · 1 message if delivery is prepared')
        }
        if ($follow.phase -in @('review','blocked') -and $follow.dispatchState -eq 'settled' -and -not $publication) {
          Button (Get-WorkText 'Takip işini kapat' 'Close follow-up') 'FollowupClose' {
            if ($null -ne (Show-WorkDocument "PR #$prNumber" $follow.operation.task (Get-WorkText 'Yayımlamadan kapat' 'Close without publishing'))) {Start-RoboWorkCommand $Context 'followup-close' $track}
          }.GetNewClosure()
        }
      }
    }
  }
  $canTransfer=!$owned -and $Work.targetId -and $Work.handoffId -and $Work.turnId -and -not $Work.publicationIntent -and -not $canOpenPr
  if ($canTransfer -and ($transfer -or $Work.phase -in @('review','blocked','pushed'))) {
    $managedStopped=$managed.phase -eq 'blocked' -and -not $managed.approvedTurnId -and -not $managed.reportedPrUrl
    if (-not $operator -and -not $Work.publication -and $Work.phase -in @('review','blocked') -and (-not $managed -or $managedStopped)) {
      Button (Get-WorkText 'PR yayınını devral' 'Take over PR publication') 'Takeover' {
        param($sender,$eventArgs)
        Show-RoboTakeoverMenu $sender $Context $Work
      }.GetNewClosure()
    }
    Button (Get-WorkText "Mevcut PR’ı bağla" 'Link existing PR') 'LinkPr' { Open-RoboPrLink $Context $Work }.GetNewClosure()
  }
  if ($operator -and -not $pr) {
    Button (Get-WorkText 'Yayın yanıtını kontrol et' 'Check publication reply') 'OperatorObserve' {
      Start-RoboWorkCommand $Context 'operator-observe' $origin
    }.GetNewClosure()
    if ($operator.phase -in @('prepared','manual') -and $operator.prMode -in @('ready','draft')) {
      Button (Get-WorkText 'Talimatı panoya al' 'Copy instruction') 'OperatorManual' {
        Start-RoboWorkCommand $Context 'operator-manual' ($origin+@('--action','confirm','--pr-mode',$operator.prMode))
      }.GetNewClosure() (Get-WorkText 'Gönderimi devralır. Talimatı kayıtlı Robo sohbetine bir kez yapıştırıp gönderin.' 'Take over delivery. Paste and send this instruction once in the saved Robo conversation.')
    }
    if ($operator.phase -eq 'prepared' -and $operator.prMode -in @('ready','draft')) {
      Button (Get-WorkText 'Onaylanan yayın talimatını ilet' 'Deliver approved publication instruction') 'OperatorRetry' {
        Start-RoboWorkCommand $Context 'operator-publish' ($origin+@('--pr-mode',$operator.prMode,'--action','confirm'))
      }.GetNewClosure()
    }
  } elseif ($managed -and -not $pr) {
    Button (Get-WorkText 'Yayın durumunu kontrol et' 'Check publication status') 'ManagedStatus' {
      Start-RoboWorkCommand $Context 'managed-status' $origin
    }.GetNewClosure()
    if ($managed.phase -eq 'gate' -and $managed.prMode -eq 'draft' -and $managed.turnId -and $managed.observedHeadSha -match '^[a-f0-9]{40}$') {
      Button (Get-WorkText "Robo’ya PR açma onayı ver" 'Authorize Robo to open PR') 'ManagedAuthorize' {
        $modeLabel=Get-RoboPrModeLabel $managed.prMode
        $title=Get-WorkText 'Robo yayın onayı' 'Robo publication approval'
        $body="@roboclaw-bot · $modeLabel · $($Work.repo) → $($Work.baseBranch)" + [Environment]::NewLine + "Commit  $($managed.observedHeadSha)"
        if ($null -ne (Show-WorkDocument $title $body (Get-WorkText 'Bu commit ile PR aç' 'Open PR with this commit'))) {
          Start-RoboWorkCommand $Context 'managed-authorize' ($origin+@('--expected-managed-turn-id',$managed.turnId,'--expected-sha',$managed.observedHeadSha,'--pr-mode',$managed.prMode))
        }
      }.GetNewClosure()
    } elseif ($managed.phase -in @('preparing','pending','authorizing','uncertain','blocked')) {
      Button (Get-WorkText 'Yayın devrini sürdür' 'Resume publication handoff') 'ManagedResume' {
        $params=$origin
        if ($managed.turnId) {$params+=@('--expected-managed-turn-id',$managed.turnId)}
        Start-RoboWorkCommand $Context 'managed-resume' $params
      }.GetNewClosure() (Get-WorkText "Aynı yayın turunu Chrome’da sürdürür." 'Continues the same publication turn in Chrome.')
    }
  }
  if ($transfer -or $pr.roboProof) { [void]$CardsStack.Children.Add($border); return }
  if (!$owned -and $Work.phase -eq 'review' -and $Work.candidate.sha -and -not $Work.publication.pushed) {
    $label=if ($approvedAction -eq 'push') {Get-WorkText 'Onaylanan push işlemini tamamla' 'Complete approved push'} else {Get-WorkText 'Dal gönderimini incele' 'Review push'}
    Button $label 'Push' { Open-RoboWorkPublication $Context $Work 'push' }.GetNewClosure()
  }
  if (!$owned -and $Work.phase -eq 'pushed' -and $Work.publication.pushed -and -not $Work.publication.prNumber -and -not $pr) {
    $label=if ($approvedAction -eq 'pr') {Get-WorkText 'Onaylanan taslak PR işlemini tamamla' 'Complete approved draft PR'} else {Get-WorkText 'Taslak PR incele' 'Review draft PR'}
    Button $label 'Pr' { Open-RoboWorkPublication $Context $Work 'pr' }.GetNewClosure()
  }
  if ($Work.phase -in @('pending','uncertain','failed','blocked') -and $Work.dispatchState -ne 'aborted') {
    Button (Get-WorkText 'Durumu kontrol et' 'Check status') 'Refresh' { Start-RoboWorkCommand $Context 'refresh' }.GetNewClosure()
  }
  if ($Work.operation.id -and -not $busy) {
    $operationId=$Work.operation.id
    if ($Work.phase -in @('pending','uncertain') -and ($Work.dispatchState -eq 'prepared' -or $Work.passiveObservation.unsent -or $Work.passiveObservation.state -eq 'completed')) {
      Button (Get-WorkText 'Gönderimi ve takibi sürdür' 'Resume delivery and follow reply') 'Resume' {
        $body="$($Work.targetId) · $operationId`n$($Work.operation.task)"
        if ($null -ne (Show-WorkDocument (Get-RoboContextLabel $Context) $body (Get-WorkText 'Bu tura devam et' 'Continue this turn'))) {
          Start-RoboWorkCommand $Context 'resume' @('--operation-id',$operationId)
        }
      }.GetNewClosure() (Get-WorkText "Aynı tur için Chrome’a bağlanır. Bekleyen komutu iletebilir." 'Reconnects to Chrome for this turn and may deliver the pending command.')
    } elseif ($Work.phase -eq 'blocked' -and $Work.retryCandidate) {
      Button (Get-WorkText 'Adayı yeniden doğrula' 'Retry candidate verification') 'Resume' {
        Start-RoboWorkCommand $Context 'resume' @('--operation-id',$operationId)
      }.GetNewClosure()
    }
  }
  if (!$owned -and $Work.canRevise -and -not $Work.publicationIntent -and -not $Work.publication.pushed) {
    Button (Get-WorkText 'Düzeltme iste' 'Request revision') 'Revise' { Open-RoboWorkRevision $Context $Work }.GetNewClosure()
  }
  if (-not $Work -and -not $busy) {
    if ($draft.canInspect) {
      if ($draft.review.state -eq 'available') {
        Button (Get-WorkText 'Görevi bu sohbette başlat' 'Start task in this conversation') 'StartSaved' {
          Start-RoboWorkCommand $Context $draft.mode $draft.arguments $draft.task
        }.GetNewClosure()
      } else {
        Button (Get-WorkText 'Sohbetin yerel takibini kontrol et' 'Check local tracking') 'InspectTarget' {
          Start-RoboWorkCommand $Context 'inspect-target' @('--target',$draft.target)
        }.GetNewClosure()
        if ($draft.review.state -eq 'blocked' -and $draft.review.canRelease -and $draft.review.handoffId -and $draft.review.turnId) {
          Button (Get-WorkText 'Önceki işin yerel takibini kapat…' 'End local tracking for previous task…') 'ReleaseTarget' {
            Confirm-RoboTargetRelease $Context $draft
          }.GetNewClosure()
        }
      }
    }
    $retryLabel=if ($draft) {Get-WorkText 'Görevi veya sohbeti değiştir' 'Edit task or conversation'} else {Get-WorkText 'Robo ile çalış' 'Work with Robo'}
    Button $retryLabel 'Retry' { Open-RoboWork $Context }.GetNewClosure()
  }
  [void]$CardsStack.Children.Add($border)
}
