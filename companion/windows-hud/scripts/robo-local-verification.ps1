$script:LocalVerificationJobs=@{}
$script:LocalVerificationWatches=@{}

$script:VerificationPreviews=@{}
$script:VerificationStatusViews=@{}

function Get-VerificationStatusLines($v) {
  $label=if ($v.targetLabel) {$v.targetLabel} else {$v.targetId}
  @($label,$v.candidateSha,$v.message,$v.summary) | Where-Object {$_} | Select-Object -Unique
  $run=$v.independentTestRun
  if ($v.candidateSha -and $run.candidateSha -ceq $v.candidateSha -and $run.checks) {
    Get-WorkText 'Bağımsız yerel test sonuçları' 'Independent local test results'
    if ($run.summary) {$run.summary}
    foreach ($c in $run.checks) {
      if ($null -ne $c.exitCode) {"$($c.command) · exit $($c.exitCode)"} else {$c.command}
    }
  } else {
    Get-WorkText 'Bu aday için bağımsız Vitest ve Oxlint sonuçları kaydedilmedi.' 'No independent Vitest and Oxlint results are recorded for this candidate.'
  }
  if ($v.checks) {
    Get-WorkText 'Yerel ajanın bildirdiği kontroller' 'Checks reported by the local agent'
    foreach ($c in $v.checks) {
      if ($null -ne $c.exitCode) {"$($c.command) · exit $($c.exitCode)"} else {$c.command}
    }
  }
}

function Set-VerificationReadError($Context,[string]$RequestId,[string]$Message) {
  $view=$script:VerificationStatusViews[$Context.key]
  if ($view -and $view.requestId -ceq $RequestId) {$view.error=$Message}
}

function Confirm-VerificationTarget($Context,$Preview,[string]$TargetId) {
  if ($script:VerificationPreviews[$Context.key] -ne $Preview) {return}
  $script:VerificationPreviews.Remove($Context.key)
  $work=Read-RoboWorkRecord $Context
  $turn=Get-RoboLocalVerificationTurn $work $work.prStatus.headSha
  $saved=Get-RoboLocalVerificationRecord $turn
  if (!$turn -or $turn.turnId -cne $Preview.turnId -or $turn.reportedCandidateSha -cne $Preview.sha -or
      $saved.requestId -cne $Preview.requestId -or ($Preview.stamp -and (Get-RoboLocalVerificationRetryStamp $saved) -cne $Preview.stamp) -or
      $TargetId -cnotin @($Preview.targets.id)) {
    [void](Show-WorkDocument 'PR Radar' (Get-WorkText 'Kayıt değişti. Güncel karttan doğrulamayı tekrar aç.' 'The record changed. Reopen verification from the current card.'))
    Update-HudView
    return
  }
  Start-RoboVerificationRead $Context $work $turn 'start' $TargetId $true $Preview.stamp
}

function Close-VerificationPicker($Context,$Preview) {
  if ($script:VerificationPreviews[$Context.key] -eq $Preview) {$script:VerificationPreviews.Remove($Context.key)}
  Update-HudView
}

function Add-VerificationPicker($Panel,$Context,$Preview,$Pal) {
  $title=Get-WorkText 'Doğrulamayı yapacak yerel ajan' 'Local agent for verification'
  Add-WorkDetailHeading $Panel $title $Pal
  [void]$Panel.Children.Add((New-NightText ("PR #"+$Context.number+' · '+$Preview.sha.Substring(0,8)+' · Vitest / Oxlint') $Pal.TitleFg))
  if ($Preview.previousMessage) {[void]$Panel.Children.Add((New-NightText $Preview.previousMessage $Pal.SubFg))}
  if ($Preview.issue) {[void]$Panel.Children.Add((New-NightText $Preview.issue $Pal.AccentFail))}
  if ($Preview.targets.Count) {
    $picker=[Windows.Controls.ComboBox]::new()
    foreach ($item in $Preview.targets) {[void]$picker.Items.Add([string]$item.label)}
    $picker.SelectedIndex=[Math]::Max(0,[array]::IndexOf(@($Preview.targets.id),$Preview.selected))
    $picker.Add_SelectionChanged({if ($picker.SelectedIndex -ge 0) {$Preview.selected=$Preview.targets[$picker.SelectedIndex].id}}.GetNewClosure())
    [Windows.Automation.AutomationProperties]::SetName($picker,$title)
    [void]$Panel.Children.Add($picker)
    $details=[Windows.Controls.Expander]::new();$details.Header=Get-WorkText 'Görev metni' 'Task text'
    $details.Foreground=ConvertFrom-BrushHex $Pal.SubFg
    $details.Content=New-NightText $Preview.task $Pal.SubFg
    [void]$Panel.Children.Add($details)
    $send=New-WorkButton (Get-WorkText 'Yerel ajana gönder' 'Send to local agent') {Confirm-VerificationTarget $Context $Preview $Preview.selected}.GetNewClosure() $Pal
    [void]$Panel.Children.Add($send)
  }
  $cancel=New-WorkButton (Get-WorkText 'Vazgeç' 'Cancel') {Close-VerificationPicker $Context $Preview}.GetNewClosure() $Pal
  [void]$Panel.Children.Add($cancel)
}

function Start-RoboVerificationRead($Context,$Work,$Turn,[string]$Mode,[string]$Target='', [bool]$ShowResult=$false,[string]$RetryCheckedAt='',[string]$ApprovalHash='') {
  $key=$Context.key
  $jobKey=if ($Mode -eq 'status') {"$key/status"} else {$key}
  if (!$key) {return}
  if ($script:LocalVerificationJobs.ContainsKey($jobKey)) {
    if ($ShowResult -and $Mode -eq 'status') {$script:LocalVerificationJobs[$jobKey].show=$true}
    return
  }
  $argsForCommand=@('--expected-handoff-id',$Work.handoffId,'--expected-turn-id',$Work.turnId,
    '--followup-handoff-id',$Turn.handoffId,'--followup-turn-id',$Turn.turnId,'--expected-sha',$Turn.reportedCandidateSha)
  if ($Target) {$argsForCommand+=@('--target',$Target)}
  if ($RetryCheckedAt) {$argsForCommand+=@('--retry-checked-at',$RetryCheckedAt)}
  if ($ApprovalHash) {$argsForCommand+=@('--approval-hash',$ApprovalHash)}
  try {
    $job=New-RoboCommandProcess 'robo-local-verification.mjs' $Context $Mode $argsForCommand ''
    $job.context=$Context;$job.mode=$Mode;$job.show=$ShowResult;$job.sourceTurn=$Turn.turnId;$job.candidate=$Turn.reportedCandidateSha
    $job.requestId=$Turn.localVerification.requestId
    $job.retryCheckedAt=$RetryCheckedAt
    $script:LocalVerificationJobs[$jobKey]=$job
    if ($Mode -in @('preview','start','lint-preview','update-preview','update-send')) {Update-HudView}
  } catch {
    if ($Mode -eq 'status') {Set-VerificationReadError $Context $Turn.localVerification.requestId $_.Exception.Message;Update-HudView}
    else {[void](Show-WorkDocument 'PR Radar' $_.Exception.Message)}
  }
}

function Open-RoboLocalVerification($Context,$Work,[string]$RetryCheckedAt='') {
  $turn=Get-RoboLocalVerificationTurn $Work $Work.prStatus.headSha
  if (!$turn) {return}
  $saved=Get-RoboLocalVerificationRecord $turn
  if ($turn.localVerification -and !$saved) {
    [void](Show-WorkDocument 'PR Radar' (Get-WorkText 'Yerel doğrulama kaydının aday ve turla eşleşmesi doğrulanamadı. Son turu inceleyin.' 'The verification record could not be matched to the candidate and turn. Inspect the latest turn.'))
    return
  }
  if ($RetryCheckedAt -and (Get-RoboLocalVerificationRetryStamp $saved) -cne $RetryCheckedAt) {
    [void](Show-WorkDocument 'PR Radar' (Get-WorkText 'Doğrulama kaydı değişti. Kartı tekrar kontrol edin.' 'The verification record changed. Check the card again.'))
    Update-HudView
    return
  }
  $mode=if ($saved -and !$RetryCheckedAt) {'status'} else {'preview'}
  if ($mode -eq 'status') {
    $script:VerificationStatusViews[$Context.key]=@{requestId=$saved.requestId;turn=$turn.turnId;sha=$turn.reportedCandidateSha;error=$null}
    $script:NightSelected="robo/$($Context.key)"
    Update-HudView
  }
  Start-RoboVerificationRead $Context $Work $turn $mode '' $true $RetryCheckedAt
}

function Update-RoboLocalVerificationJobs {
  foreach ($key in @($script:LocalVerificationJobs.Keys)) {
    $job=$script:LocalVerificationJobs[$key]
    if (!$job.process.HasExited -or !$job.output.IsCompleted -or !$job.errors.IsCompleted) {continue}
    $script:LocalVerificationJobs.Remove($key)
    try {
      $result=$job.output.Result | ConvertFrom-Json -ErrorAction Stop
      if (!$result.ok) {throw $(if ($result.message) {$result.message} else {Get-WorkText 'Yerel doğrulama kaydı okunamadı.' 'Could not read the local verification record.'})}
      if ($result.review.published) {[void](Show-WorkDocument 'PR Radar' $result.review.message);continue}
      $current=Read-RoboWorkRecord $job.context
      $turn=Get-RoboLocalVerificationTurn $current $current.prStatus.headSha
      if (!$turn -or $turn.turnId -cne $job.sourceTurn -or $turn.reportedCandidateSha -cne $job.candidate) {continue}
      if ($job.mode -in @('update-preview','lint-preview')) {
        $r=$result.review
        $title="PR #$($job.context.number)"
        if ($r.kind -in @('correction','lint')) {
          $submit=if ($r.kind -eq 'lint') {Get-WorkText 'Aynı Robo sohbetine gönder' 'Send to the same Robo chat'} else {Get-WorkText "Düzeltme görevini Robo’ya gönder" 'Send correction task to Robo'}
          $confirmed=Show-WorkDocument $title $r.task $submit $false ($current.targetLabel+' · '+$current.prStatus.url)
          if ($null -ne $confirmed) {
            Start-RoboWorkCommand $job.context 'pr-followup' @('--expected-handoff-id',$current.handoffId,'--expected-turn-id',$current.turnId,'--expected-sha',$r.headSha,'--expected-correction-turn',$turn.turnId,'--operation-id',$r.operationId,'--task-stdin') $r.task
          }
        } elseif ($r.kind -eq 'approval' -and $r.approvalHash) {
          $body=@("$($r.fork) · $($r.branch)","$($r.remoteSha) → $($r.sha)","$($r.base) · $($r.main)",$turn.localVerification.independentTestRun.summary,'',$r.files) -join [Environment]::NewLine
          if ($null -ne (Show-WorkDocument $title $body (Get-WorkText 'Bu commit için push onayı ver' 'Approve push of this commit'))) {
            Start-RoboVerificationRead $job.context $current $turn 'update-send' '' $true '' $r.approvalHash
          }
        } else {throw 'Dal güncelleme önizlemesi okunamadı.'}
        continue
      }
      $retryPreview=$false
      if ($job.mode -eq 'preview' -and $job.retryCheckedAt) {
        $saved=Get-RoboLocalVerificationRecord $turn
        if ((Get-RoboLocalVerificationRetryStamp $saved) -cne $job.retryCheckedAt -or
            (Get-RoboLocalVerificationRetryStamp $result.verification) -cne $job.retryCheckedAt -or
            $saved.requestId -cne $result.verification.requestId) {
          throw (Get-WorkText 'Doğrulama kaydı değişti. Kartı tekrar kontrol edin.' 'The verification record changed. Check the card again.')
        }
        $retryPreview=$true
      }
      if ($job.mode -eq 'preview' -and ($retryPreview -or (!$result.verification.requestId -and !$turn.localVerification))) {
        $targets=@($result.targets | Where-Object {$_.id -and $_.label})
        $issue=if (!$targets.Count) {Get-WorkText 'Kullanılabilir yerel ajan bulunamadı. Ajan bağlantısını kontrol edip yeniden dene.' 'No local agent is available. Check the agent connection and retry.'}
        if ([string]::IsNullOrWhiteSpace($result.task)) {throw (Get-WorkText 'Görev metni alınamadı. Karttan tekrar dene.' 'The task text is missing. Retry from the card.')}
        $selected=if ($turn.localVerification.targetId -cin $targets.id) {$turn.localVerification.targetId} elseif ($targets.Count) {$targets[0].id}
        $script:VerificationPreviews[$job.context.key]=@{turnId=$turn.turnId;sha=$turn.reportedCandidateSha;requestId=$turn.localVerification.requestId
          stamp=$job.retryCheckedAt;targets=$targets;task=$result.task;selected=$selected;issue=$issue;previousMessage=$result.verification.message}
      } else {
        $v=$result.verification
        if (!$v -or (!$v.message -and !$v.summary -and !$v.candidateSha)) {throw (Get-WorkText 'Doğrulama sonucu okunamadı. Karttan son turu kontrol et.' 'The verification result could not be read. Check the latest turn on the card.')}
        if ($job.mode -eq 'status') {Set-VerificationReadError $job.context $job.requestId ''}
        if ($v.phase -in @('starting','prepared','pending','dispatched','running')) {
          $script:LocalVerificationWatches[$job.context.key]=@{context=$job.context;turn=$turn.turnId;due=[datetime]::UtcNow.AddSeconds(15)}
        }
      }
    } catch {
      if ($job.mode -eq 'status') {Set-VerificationReadError $job.context $job.requestId $_.Exception.Message}
      elseif ($job.show) {[void](Show-WorkDocument 'PR Radar' $_.Exception.Message)}
    } finally {$job.process.Dispose();Update-HudView}
  }
  foreach ($key in @($script:LocalVerificationWatches.Keys)) {
    $watch=$script:LocalVerificationWatches[$key]
    if ([datetime]::UtcNow -lt $watch.due -or $script:LocalVerificationJobs.ContainsKey("$key/status")) {continue}
    $script:LocalVerificationWatches.Remove($key)
    $work=Read-RoboWorkRecord $watch.context
    $turn=Get-RoboLocalVerificationTurn $work $work.prStatus.headSha
    if ($turn -and $turn.turnId -ceq $watch.turn) {Start-RoboVerificationRead $watch.context $work $turn 'status'}
  }
}
