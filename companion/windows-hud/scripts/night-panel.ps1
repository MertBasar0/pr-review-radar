# Session list for the Windows HUD. This projection only reads local records.
. "$PSScriptRoot/agent-guidance.ps1"
. "$PSScriptRoot/robo-pr-scope.ps1"

function New-NightAction($Code,$Label,$Effect,$Next) {
  @{code=$Code; label=$Label; effect=$Effect; next=$Next}
}

function Get-NightTimestamp($value) {
  if ($value -is [datetime] -or $value -is [datetimeoffset]) {return [datetimeoffset]$value}
  $parsed=[datetimeoffset]::MinValue
  if ($value -and [datetimeoffset]::TryParse([string]$value,[cultureinfo]::InvariantCulture,[Globalization.DateTimeStyles]::AssumeUniversal,[ref]$parsed)) {return $parsed}
  return [datetimeoffset]::MinValue
}

function Get-NightHudRecommendation($Action,$State,$Ci,$Busy) {
  if ($State -in @('merged','closed')) {return Get-WorkText 'PR kapandı. Bu işin kaydını arşivleyebilirsin.' 'The PR is closed. You can archive this work.'}
  switch ($Action.code) {
    'InspectChatBlocker' {return Get-WorkText 'Aynı sohbeti bekleten turun yanıtını kontrol et.' 'Check the reply for the turn holding this conversation.'}
    'verify' {return Get-WorkText 'Son turun Git sonucunu doğrula.' 'Verify the Git result of the last turn.'}
    'Inspect' {return Get-WorkText 'Son turun kaydını ve varsa yanıtını kontrol et.' 'Check the last turn and its recorded reply.'}
    'localVerification' {return Get-WorkText 'Son turdaki adayı yerelde doğrulamak için görev hazırla.' 'Prepare a local verification task for the candidate from the latest turn.'}
    'PrStatus' {return Get-WorkText "Takip görevinden önce bağlı PR’ın yazarını ve güncel commit’ini doğrula." 'Verify the linked PR author and current commit before continuing.'}
    'refreshPr' {return Get-WorkText "Güncel commit ile CI sonuçlarını GitHub’dan al." 'Read the current commit and CI results from GitHub.'}
    'review' {return Get-WorkText 'Açık inceleme bulgusunu ajanla ele al ve düzeltmeyi bir testle doğrula.' 'Address the open review feedback and verify the change with a test.'}
    'conflict' {return Get-WorkText 'Hedef dalla çakışmayı çöz ve etkilenen testleri çalıştır.' 'Resolve conflicts with the base branch and run the affected tests.'}
    'saved' {return Get-WorkText 'Daha önce kaydettiğin takip görevini gözden geçir.' 'Review your saved follow-up task.'}
    'update' {return Get-WorkText "Yerel çalışma ile açık PR’ın commit farkını incele." 'Review the difference between the local work and the open PR.'}
    'rereview' {return Get-WorkText 'CI geçti. Güncel commit için yeniden inceleme iste.' 'CI passed. Request a review of the current commit.'}
    'approvalMessage' {return Get-WorkText "Bekleyen CI koşusu için maintainer’dan çalıştırma onayı iste." 'Ask a maintainer to approve the pending CI run.'}
    {$_ -in @('OwnedUpdate','FollowupPrepare','FollowupAuthorize')} {return Get-WorkText 'Hazırlanan yamayı incele ve PR dalına gönderilip gönderilmeyeceğine karar ver.' 'Review the patch and decide whether to update the PR branch.'}
    {$_ -in @('Followup','Consult','continue','ci')} {
      if ($Ci -eq 'failed') {return Get-WorkText "Güncel PR commit’inde başarısız olan CI koşusunun nedenini bul ve gerekli düzeltmeyi öner." 'Find the cause of the failing CI check on the current PR commit and propose a fix.'}
      return Get-WorkText 'Son turdan kalan açık işi belirle ve bir sonraki somut adımı öner.' 'Identify what remains from the last turn and propose the next concrete step.'
    }
  }
  if ($Busy) {return Get-WorkText 'Mevcut turun yanıtını bekle.' 'Wait for the current reply.'}
  if ($Ci -eq 'pending') {return Get-WorkText 'CI sonucunu bekle.' 'Wait for the CI result.'}
  return $Action.next
}

function Get-NightWorkModel($Row) {
  $local = $null -ne $Row.session
  $record = if ($local) {$Row.session} elseif ($Row.work) {$Row.work} elseif ($Row.consult) {$Row.consult} else {$Row.context}
  $kind = if ($local) {Get-WorkText 'Yerel ajan' 'Local agent'} else {'Robo'}
  $number = if ($local) {$record.prNumber} elseif ($record.prStatus.number) {$record.prStatus.number} else {$record.publication.prNumber}
  $pr = if ($number) {Get-ObservedPR @{repo=$record.repo;prNumber=$number}}
  $follow=$null
  $cached = $record.prStatus
  if ($cached.headSha -and $pr.headRefOid -and ($cached.headSha -ne $pr.headRefOid -or ($cached.state -and $pr.state -and $cached.state -ne $pr.state)) -and
      (Get-NightTimestamp $cached.checkedAt) -gt (Get-NightTimestamp $pr.verifiedAt)) {
    # A status refresh can know about a newer commit, close, or reopen than the last sweep.
    $pr=$null
  }
  $head = if ($pr.headRefOid) {$pr.headRefOid} else {$cached.headSha}
  $stamp = if ($pr.verifiedAt) {$pr.verifiedAt} else {$cached.checkedAt}
  $state = if ($pr.state) {$pr.state} else {$cached.state}
  $ci = if ($pr.headRefOid -and $pr.headRefOid -eq $head) {$pr.ciState}
  $fresh = (Get-NightTimestamp $stamp) -gt [datetimeoffset]::Now.AddMinutes(-30) -and !$pr.observationError
  $open = $number -and $state -eq 'open'
  $ownedPr=$record.originKind -eq 'pull_request'
  $identity = if ($ownedPr -or (!$Row.work -and !$local -and $Row.context.kind -eq 'pr')) {"$kind · PR #$($Row.context.number)"} else {"$kind · #$($record.issueNumber)"}
  if ($number -and !$ownedPr) {$identity += " → PR #$number"}
  $issue = @($script:WatchState.tracked)+@($script:WatchState.archived) | Where-Object {$_ -and $_.kind -eq 'issue' -and $_.number -eq $record.issueNumber -and $_.repo -eq $record.repo} | Select-Object -First 1
  $title = if ($record.title) {$record.title} elseif ($record.issueTitle) {$record.issueTitle} elseif ($issue.title) {$issue.title} elseif ($pr.title) {$pr.title} else {$record.repo+' #'+$record.issueNumber}
  $owner = Get-WorkText 'Sende' 'Your turn'
  $mine = $true
  $read = Get-WorkText 'göndermez' 'no message'
  $preview = Get-WorkText 'önce metni gösterir' 'preview first'
  $after = Get-WorkText 'Sonuçları ve açık işleri incele' 'Review results and open work'
  $detail = New-NightAction 'detail' (Get-WorkText 'Ayrıntıyı aç' 'Open details') $read $after
  $action = $detail
  $event = if ($record.summary) {([string]$record.summary -split '\r?\n')[0]} else {Get-WorkText 'İş kaydı hazır' 'Work record available'}
  $prLabel=switch ($state) {'open' {Get-WorkText 'açık' 'open'} 'merged' {Get-WorkText 'birleştirildi' 'merged'} 'closed' {Get-WorkText 'kapalı' 'closed'} default {Get-WorkText 'durum bilinmiyor' 'unknown'}}
  $parallel = if ($number) {"PR #$number · $prLabel"} else {Get-WorkText 'PR henüz bağlı değil' 'No linked PR'}
  if ($head) {$parallel += ' · '+([string]$head).Substring(0,[math]::Min(8,([string]$head).Length))}
  if ($stamp) {$parallel += ' · '+(Format-RelativeAge $stamp)}
  if ($number -and !$fresh) {$parallel += ' · '+(Get-WorkText 'güncel kontrol gerekli' 'refresh needed')}
  $ask = New-NightAction 'continue' (Get-WorkText 'Aynı ajanla devam et' 'Continue with agent') $preview $after
  $busy = $false
  $resumeBlocked = $false
  $turnNeedsAttention = $false
  $previousCandidateNote=$null
  if ($local) {
    $busy = (Test-SessionVerificationPending $record) -or $record.phase -in @('running','starting','uncertain')
    $action = $ask
    if (Test-SessionVerificationPending $record) {
      $event = Get-WorkText 'Git doğrulaması bekleniyor' 'Git verification pending'
      $action = New-NightAction 'verify' (Get-WorkText 'Turu doğrula' 'Verify turn') $read (Get-WorkText 'Doğrulanan yanıttan devam et' 'Continue from the verified reply')
    } elseif ($busy) {
      $owner=$kind; $mine=$false
      $event=if ($record.phase -eq 'uncertain') {Get-WorkText 'Tur sonucu belirsiz' 'Turn outcome uncertain'} else {Get-WorkText 'Ajan çalışıyor' 'Agent working'}
      $action=New-NightAction 'inspect' (Get-WorkText 'Son turu incele' 'Inspect last turn') $read $after
    }
  } elseif ($Row.consult) {
    $action=$detail
    if ($record.phase -eq 'settled') {
      $event=Get-WorkText 'Robo yanıtı hazır' 'Robo reply available'
      $action=New-NightAction 'Consult' (Get-WorkText "Robo’ya yanıtla…" 'Reply to Robo…') $preview $after
    } elseif ($record.phase -in @('pending','uncertain')) {
      $event=Get-WorkText 'Danışma turunun yanıtı bekleniyor' 'Waiting for the consultation reply'
      if ($record.dispatchState -eq 'dispatched') {$owner='Robo';$mine=$false}
    }
  } else {
    $follow = @($record.followups | Where-Object {$_}) | Select-Object -Last 1
    $turn = if ($follow) {$follow} else {$record}
    $phase = $turn.phase
    if ($turn.summary) {$event=([string]$turn.summary -split '\r?\n')[0]}
    $resumeBlocked = $open -and $phase -eq 'blocked' -and $(if ($follow) {Test-RoboFollowupReady $follow} else {$ownedPr -and (Test-RoboRootFollowupReady $record)})
    $recordedCandidate=if ($open -and !($Row.context.key -and $script:RoboWorkJobs -and $script:RoboWorkJobs[$Row.context.key])) {
      Get-RoboLocalVerificationTurn $record $cached.headSha
    }
    if ($open -and $follow -and !$follow.reportedCandidateSha -and $ownedPr -and $record.phase -eq 'blocked' -and !$record.candidate -and $record.reportedCandidateSha -ne $head -and
        $record.guidanceTurnId -ceq $record.turnId -and $record.reportedCandidateSha -match '^[a-f0-9]{40}$') {
      $previousCandidateNote=(Get-WorkText 'İlk turda bildirilen aday' 'Candidate reported in the first turn')+' '+$record.reportedCandidateSha.Substring(0,8)+' · '+(Get-WorkText 'doğrulanmış yama kaydı yok' 'no verified patch on record')
    }
    $busy = $phase -in @('pending','uncertain','publishing','preparing')
    $turnNeedsAttention = $busy -or $phase -in @('blocked','review','gate') -or $turn.managedPublication.phase -eq 'gate' -or
      ($follow -and $turn.phase -eq 'answered' -and $turn.recommendation -and $turn.guidanceTurnId -ceq $turn.turnId -and $turn.baseSha -eq $head)
    $action = New-NightAction 'Inspect' (Get-WorkText 'Son turu incele' 'Inspect last turn') $read $after
    if ($busy) {
      $dispatch = if ($follow) {$follow.dispatchState} else {$record.dispatchState}
      if ($dispatch -eq 'dispatched') {
        $owner='Robo'; $mine=$false; $event=Get-WorkText 'Robo yanıtı bekleniyor' 'Waiting for Robo'
      } else {$event=Get-WorkText 'Gönderim veya yanıt teyidi bekleniyor' 'Delivery or reply unconfirmed'}
    } elseif ($ownedPr -and $phase -eq 'review' -and $turn.candidate.sha) {
      $event=Get-WorkText 'Mevcut PR için yama hazır' 'Patch ready for the existing PR'
      $action=New-NightAction 'OwnedUpdate' (Get-WorkText 'PR dalıma gönderimi incele' 'Review update to my PR branch') (Get-WorkText 'onay sorar' 'approval required') $after
    } elseif (!$ownedPr -and $follow -and ($phase -in @('review','gate') -or $follow.managedPublication.phase -eq 'gate')) {
      $event=Get-WorkText 'Takip düzeltmesi hazır' 'Follow-up change ready'
      $action = if ($phase -eq 'gate' -or $follow.managedPublication.phase -eq 'gate') {New-NightAction 'FollowupAuthorize' (Get-WorkText 'PR dalını güncelle…' 'Update PR branch…') (Get-WorkText 'onay sorar' 'approval required') $after} else {New-NightAction 'FollowupPrepare' (Get-WorkText 'Dal güncellemesini incele' 'Review branch update') (Get-WorkText 'önizleme' 'preview') $after}
    } elseif ($recordedCandidate -and $head -ne $cached.headSha) {
      $action=New-NightAction 'PrStatus' (Get-WorkText 'PR bağlantısını doğrula' 'Verify linked PR') $read $after
    } elseif ($recordedCandidate -and $recordedCandidate.localVerification) {
      $verification=Get-RoboLocalVerificationRecord $recordedCandidate
      if ($verification) {
        $event=Get-RoboLocalVerificationEvent $verification
        $waiting=$verification.phase -in @('starting','running')
        $mine=!$waiting
        $owner=if ($waiting) {Get-WorkText 'Yerel ajan' 'Local agent'} else {Get-WorkText 'Sende · yerel' 'Your turn · local'}
        $label=if ($waiting -or $verification.phase -eq 'uncertain') {Get-WorkText 'Yerel doğrulama durumunu aç' 'View local verification status'}
               else {Get-WorkText 'Yerel doğrulama sonucunu aç' 'View local verification result'}
        $stamp=Get-RoboLocalVerificationRetryStamp $verification
        $run=$verification.independentTestRun
        $tests=@($run.checks | Where-Object {$_})
        if ($verification.phase -eq 'reported' -and $run.candidateSha -ceq $recordedCandidate.reportedCandidateSha -and
            $tests.Count -ge 2 -and !@($tests | Where-Object {$null -eq $_.exitCode -or $_.exitCode -ne 0}).Count -and
            ($tests.log -match '^vitest-[a-f0-9]{16}\.log$') -and ($tests.log -match '^oxlint-[a-f0-9]{16}\.log$')) {
          $action=New-NightAction 'testedUpdate' (Get-WorkText 'PR dalımı güncellemeyi incele' 'Review update to my PR branch') $preview $after
        } elseif (Test-RoboLintCorrection $recordedCandidate $verification) {
          $action=New-NightAction 'lintCorrection' (Get-WorkText "Lint düzeltmesini Robo’ya gönder" 'Send lint fix to Robo') $preview $after
        } elseif ($stamp) {
          $retryLabel=if ($verification.phase -eq 'failed') {Get-WorkText 'Yerel doğrulamayı yeniden dene…' 'Retry local verification…'} else {Get-WorkText 'Yerel doğrulamayı yeniden hazırla…' 'Prepare local verification again…'}
          $action=New-NightAction 'localVerificationRetry' $retryLabel $preview $after
          $action.retryCheckedAt=$stamp
        } else {$action=New-NightAction 'localVerificationStatus' $label $read $after}
      }
    } elseif ($recordedCandidate) {
      $candidateShort=$recordedCandidate.reportedCandidateSha.Substring(0,8)
      $event=Get-WorkText "Robo’nun bildirdiği aday $candidateShort yerel doğrulama bekliyor." "Candidate $candidateShort reported by Robo awaits local verification."
      $owner=Get-WorkText 'Sende · yerel' 'Your turn · local'
      $action=New-NightAction 'localVerification' (Get-WorkText 'Yerel doğrulamayı hazırla…' 'Prepare local verification…') $preview $after
    } elseif ($phase -eq 'blocked' -and !$resumeBlocked) {
      $event = if ($turn.message) {$turn.message} else {Get-WorkText 'İşte engel var' 'Work blocked'}
    } elseif ($open -and (Test-RoboFollowupReady $follow)) {
      $action=New-NightAction 'Followup' (Get-WorkText 'Robo ile devam et…' 'Continue with Robo…') $preview (Get-WorkText 'Aynı sohbette yanıtı izle' 'Follow the reply in this chat')
    }
  }
  if ($open -and $fresh -and $turnNeedsAttention) {
    if ($ci -eq 'failed') {$parallel += ' · '+(Get-WorkText 'CI başarısız' 'CI failed')}
    if ($ci -eq 'approval_required') {$parallel += ' · '+(Get-WorkText 'CI onay bekliyor' 'CI needs approval')}
    if ($ci -eq 'pending') {$parallel += ' · '+(Get-WorkText 'CI sürüyor' 'CI running')}
  } elseif ($open -and $fresh) {
    if ($ci -eq 'failed') {
      $event=Get-WorkText '✕ GitHub CI başarısız' '✕ GitHub CI failed'
      if (!$busy -and !$follow -and (!$ownedPr -or $phase -in @('answered','published','closed','blocked'))) {
        $code=if ($local) {'ci'} else {'Followup'}
        $action=New-NightAction $code (Get-WorkText 'CI düzeltmesi iste…' 'Request CI fix…') $preview $after
      }
    } elseif ($ci -eq 'approval_required') {
      $owner=Get-WorkText "Maintainer’da" 'Maintainer'; $mine=$false
      $event=Get-WorkText 'CI çalıştırması onay bekliyor' 'CI run needs approval'
      $action=New-NightAction 'approvalMessage' (Get-WorkText 'Onay mesajı hazırla' 'Prepare approval message') (Get-WorkText 'panoya kopyalar' 'copies to clipboard') $after
    } elseif ($ci -eq 'pending' -and !$busy) {
      $owner='CI'; $mine=$false; $event=Get-WorkText 'GitHub CI bekleniyor' 'Waiting for GitHub CI'; $action=$detail
    }
    if ($local -and (@($pr.reviewThreads | Where-Object {$_ -and !$_.resolved -and !$_.outdated}).Count -or $pr.reviewDecision -eq 'CHANGES_REQUESTED')) {
      $mine=$true; $owner=Get-WorkText 'Sende' 'Your turn'; $event=Get-WorkText 'İnceleme geri bildirimi var' 'Review feedback available'
      if ($busy) {$parallel += ' · '+(Get-WorkText 'önceki tur bekliyor' 'previous turn pending')}
      $action=New-NightAction 'review' (Get-WorkText 'Takip işi olarak kaydet…' 'Save feedback task…') (Get-WorkText 'yerel taslak' 'local draft') $after
    }
  }
  if ($local -and !$busy -and @(Get-NightLocalDrafts $record | Where-Object {$_}).Count) {
    $mine=$true; $owner=Get-WorkText 'Sende' 'Your turn'
    $action=New-NightAction 'saved' (Get-WorkText 'Kayıtlı takip işini aç' 'Open saved follow-up') $preview $after
  }
  if ($local -and !$busy -and $fresh -and $open -and $action.code -eq 'continue' -and $record.headSha -match '^[a-f0-9]{40}$' -and $head -and $head -ne $record.headSha) {
    $action=New-NightAction 'update' (Get-WorkText 'Dal farkını incele…' 'Review branch difference…') (Get-WorkText 'onay sorar' 'approval required') $after
  }
  if ($local -and !$busy -and $fresh -and $open -and $action.code -eq 'continue') {
    if ($pr.mergeable -eq 'CONFLICTING') {
      $event=Get-WorkText 'Hedef dalla çakışma var' 'Conflicts with the base branch'
      $action=New-NightAction 'conflict' (Get-WorkText 'Çakışmayı ele al…' 'Resolve conflicts…') $preview (Get-WorkText 'Farkı ve testleri incele' 'Review the patch and tests')
    } elseif ($ci -eq 'passed' -and $pr.reviewThreadsComplete -and !$pr.observationError) {
      $latestBot=@($pr.commentRevisions|Where-Object {$_.author -match 'clawsweeper' -and $_.body -match 'clawsweeper-review-version'}|Sort-Object updatedAt -Descending)|Select-Object -First 1
      $receipt=Get-OperatorReceipt $record $pr
      if ($receipt -or ($latestBot -and $latestBot.body -match ('clawsweeper-review-version[^>]*sha='+[regex]::Escape($head)))) {
        $owner=Get-WorkText "İncelemede" 'Review';$mine=$false
        $event=switch ($receipt.reviewStage) {
          'sent' {Get-WorkText 'CI geçti · inceleme isteği gönderildi' 'CI passed · review requested'}
          'queued' {Get-WorkText 'CI geçti · inceleme sırada' 'CI passed · review queued'}
          default {Get-WorkText 'CI geçti · inceleme kaydı var' 'CI passed · review recorded'}
        }
        $action=$detail
      } elseif ($latestBot) {
        $event=Get-WorkText 'CI geçti · inceleme önceki commit için' 'CI passed · previous commit reviewed'
        $action=New-NightAction 'rereview' (Get-WorkText 'Yeniden inceleme iste…' 'Request re-review…') (Get-WorkText 'onayla 1 PR yorumu' 'approve one PR comment') (Get-WorkText 'ClawSweeper yanıtını izle' 'Follow the ClawSweeper reply')
      }
    }
  }
  if ($open -and !$fresh -and !$busy -and $action.code -eq 'detail') {
    $event=Get-WorkText 'Son PR kontrolü eski' 'PR snapshot needs refreshing'
    $action=New-NightAction 'refreshPr' (Get-WorkText 'PR durumunu yenile' 'Refresh PR status') $read (Get-WorkText 'Güncel commit ve koşuları incele' 'Inspect current head and checks')
  }
  if (!$local -and $Row.work -and $action.code -in @('refreshPr','Followup') -and
      ($cached.headSha -ne $head -or !$cached.authorId) -and ($record.publication.pushed -or $cached.roboProof -or $ownedPr)) {
    $action=New-NightAction 'PrStatus' (Get-WorkText 'PR bağlantısını doğrula' 'Verify linked PR') $read $after
  } elseif ($action.code -eq 'Followup' -and $(if ($ownedPr) {
    !$record.prBinding.authorId -or $cached.authorId -ne $record.prBinding.authorId -or $cached.author -ne $record.prBinding.author -or
      !(Test-RoboRootFollowupReady $record)
  } else {$cached.authorId -ne 309084314 -or $cached.author -ne 'roboclaw-bot'})) {
    $action=$detail
  }
  if ($action.code -eq 'Followup' -and (!$record.handoffId -or !$record.turnId -or !$record.targetId -or
      $cached.headSha -notmatch '^[a-f0-9]{40}$' -or $cached.state -ne 'open' -or $cached.url -ne "https://github.com/$($record.repo)/pull/$number")) {
    $action=$detail
  }
  if ($Row.work -and $record.targetId -and $record.chatBlocker.targetId -ceq $record.targetId -and $record.chatBlocker.state -in @('protected','blocked') -and $number) {
    $mine=$true; $owner=Get-WorkText 'Sende' 'Your turn'
    $event=if ($record.chatBlocker.previousTitle) {(Get-WorkText 'Bekleyen tur' 'Pending turn')+' · '+$record.chatBlocker.previousTitle}
      else {Get-WorkText 'Sohbette bekleyen bir tur var' 'A turn is holding this conversation'}
    $action=New-NightAction 'InspectChatBlocker' (Get-WorkText 'Bekleyen turu incele' 'Inspect pending turn') $read (Get-WorkText 'Kayıtlı yanıtı ve sonraki adımı incele' 'Review the saved reply and next action')
  }
  if ($state -in @('merged','closed')) {$owner='GitHub';$mine=$false;$event="PR · $prLabel";$action=$detail}
  if (!$record.handoffId -and !$follow -and !$Row.consult) {$action=$detail}
  $agent=Get-NightAgentRecommendation $Row
  $recommendation=if (!$number -or !$agent.headSha -or $agent.headSha -eq $head) {$agent.text}
  $source=if ($local) {Get-WorkText 'Yerel ajan önerisi' 'Local agent recommendation'} else {Get-WorkText 'Robo önerisi' 'Robo recommendation'}
  if (!$recommendation -or $state -in @('merged','closed')) {
    $source=Get-WorkText 'HUD önerisi' 'HUD suggestion'
    $recommendation=Get-NightHudRecommendation $action $state $(if ($fresh) {$ci}) $busy
  }
  if ($action.code -eq 'testedUpdate') {
    $source=Get-WorkText 'HUD önerisi' 'HUD suggestion'
    $recommendation=Get-WorkText 'Test edilen adayı güncel hedef dalla karşılaştır.' 'Compare the tested candidate with the current base branch.'
  } elseif ($action.code -eq 'lintCorrection') {
    $event=$verification.independentTestRun.summary
    $source=Get-WorkText 'HUD önerisi' 'HUD suggestion'
    $recommendation=Get-WorkText 'Oxlint hatasını aynı Robo sohbetine gönder. Görevi önce gözden geçirebilirsin.' 'Review the lint error and send the task to the same Robo conversation.'
  } elseif ($action.code -in @('localVerificationStatus','localVerificationRetry')) {
    if ($action.code -eq 'localVerificationRetry' -and $verification.phase -eq 'failed') {
      $source=Get-WorkText 'HUD önerisi' 'HUD suggestion'
      $short=$verification.candidateSha.Substring(0,8)
      $recommendation=Get-WorkText "Önceki tur test sonucu vermedi. $short için yerel ajanı seçip Vitest ve Oxlint doğrulamasını yeniden başlat." "The previous turn produced no test results. Select a local agent to retry Vitest and Oxlint for $short."
    } elseif ($verification.independentTestRun.summary -and $verification.independentTestRun.candidateSha -ceq $verification.candidateSha) {
      $source=Get-WorkText 'Bağımsız yerel doğrulama' 'Independent local verification'
      $recommendation=$verification.independentTestRun.summary
    } elseif ($verification.summary) {
      $source=Get-WorkText 'Yerel ajan raporu' 'Local agent report'
      $recommendation=([string]$verification.summary -split '\r?\n')[0]
    } else {
      $source=Get-WorkText 'Yerel doğrulama' 'Local verification'
      $recommendation=if ($verification.message) {$verification.message} else {$event}
    }
  }
  if ($Row.work) {
    $scope=Get-RoboPrGuidance $record $head
    if ($scope.action -eq 'inspect-patch' -and $action.code -eq 'Followup' -and !$busy -and $open) {
      $action=New-NightAction 'inspectPatch' (Get-WorkText 'Yama farkını incele' 'Compare published changes') (Get-WorkText "GitHub’dan okur" 'reads GitHub') $scope.recommendation
      $event=$scope.current
      $source=Get-WorkText 'HUD önerisi' 'HUD suggestion'
      $recommendation=$scope.recommendation
    }
    if ($script:RoboWorkErrors -and $Row.context.key) {
      $problem=$script:RoboWorkErrors[$Row.context.key]
      if ($problem.mode -eq 'pr-followup' -and $problem.code -like 'SOURCE_*' -and $action.code -notin @('localVerification','localVerificationStatus','localVerificationRetry')) {
        $event=$problem.message
        $recommendation=$problem.message
        $source='HUD'
        if ($action.code -in @('Followup','inspectPatch') -and !$busy) {
          $action=New-NightAction 'Followup' (Get-WorkText 'Taslağı gözden geçir…' 'Review saved draft…') $preview $after
        }
      }
    }
    if ($action.code -in @('localVerification','localVerificationRetry','testedUpdate','lintCorrection') -and $script:LocalVerificationJobs -and $Row.context.key) {
      $job=$script:LocalVerificationJobs[$Row.context.key]
      if ($job.mode -eq 'lint-preview') {
        $event=Get-WorkText 'Lint günlüğü okunuyor…' 'Reading lint log…'
        $action=New-NightAction 'watch' $event $read ''
      }
      if ($job.mode -in @('update-preview','update-send')) {
        $event=if ($job.mode -eq 'update-preview') {Get-WorkText 'Aday güncel hedef dalla karşılaştırılıyor…' 'Comparing candidate and base…'} else {Get-WorkText 'Onaylanan dal güncellemesi denetleniyor…' 'Checking approved branch update…'}
        $action=New-NightAction 'watch' $event $read ''; $recommendation=$event; $source='HUD'
      }
      if ($job.mode -in @('preview','start')) {
        $event=if ($job.mode -eq 'preview') {Get-WorkText 'Yerel ajanlar yükleniyor…' 'Loading local agents…'} else {Get-WorkText 'Yerel doğrulama başlatılıyor…' 'Starting local verification…'}
        $recommendation=$event; $source='HUD'; $action=New-NightAction 'watch' $event $read ''
      }
    }
    if ($script:RoboWorkJobs -and $Row.context.key) {
      $progress=Get-RoboFollowupPreflightText $Row.context $record
      if (!$progress -and $script:RoboWorkJobs["$($Row.context.key)/inspect-pr-scope"]) {
        $progress=Get-WorkText "GitHub’daki dosyalar karşılaştırılıyor…" 'Comparing changed files on GitHub…'
      }
      if ($progress) {
        $event=$progress; $recommendation=$progress; $source='HUD'
        $action=New-NightAction 'watch' (Get-WorkText 'Kontrol sürüyor' 'Checking…') $read ''
      }
    }
  }
  @{row=$Row; local=$local; record=$record; pr=$pr; key=$Row.key; owner=$owner; mine=$mine; identity=$identity; title=$title; event=$event; parallel=$parallel; action=$action; head=$head; stamp=$stamp; recommendation=$recommendation; recommendationSource=$source; previousCandidateNote=$previousCandidateNote}
}

function New-NightText($Value,$Color,[double]$Size=12,[bool]$Short=$false) {
  $t=[Windows.Controls.TextBlock]::new()
  $t.Text=[string]$Value; $t.Foreground=ConvertFrom-BrushHex $Color; $t.FontSize=$Size
  if ($Short) {$t.TextTrimming='CharacterEllipsis'; $t.ToolTip=[string]$Value} else {$t.TextWrapping='Wrap'}
  $t.Margin=[Windows.Thickness]::new(0,1,0,1)
  return $t
}

function New-NightDetail($m,$Pal,[bool]$ForActions=$false) {
  $CardsStack=[Windows.Controls.StackPanel]::new()
  $sections=!$ForActions
  if ($sections -and $m.row.context.key -and $script:VerificationStatusViews) {
    $view=$script:VerificationStatusViews[$m.row.context.key]
    if ($view) {
      $turn=Get-RoboLocalVerificationTurn $m.record $m.head
      $v=Get-RoboLocalVerificationRecord $turn
      if ($v -and $v.requestId -ceq $view.requestId -and $turn.turnId -ceq $view.turn -and $v.candidateSha -ceq $view.sha) {
        Add-WorkDetailHeading $CardsStack (Get-WorkText 'Yerel doğrulama durumu' 'Local verification status') $Pal
        foreach ($line in (Get-VerificationStatusLines $v)) {[void]$CardsStack.Children.Add((New-NightText $line $Pal.TitleFg))}
        if ($view.error) {[void]$CardsStack.Children.Add((New-NightText $view.error $Pal.AccentFail))}
      } else {$script:VerificationStatusViews.Remove($m.row.context.key)}
    }
  }
  if ($sections -and $m.recommendation) {
    Add-WorkDetailHeading $CardsStack (Get-WorkText 'Sıradaki adım' 'Next step') $Pal
    $recommendation=@($m.recommendationSource,$m.recommendation) -ne '' -join ' · '
    [void]$CardsStack.Children.Add((New-NightText $recommendation $Pal.TitleFg 12))
  }
  if ($m.pr -or $m.record.prStatus) {
    if ($sections) {Add-WorkDetailHeading $CardsStack 'GitHub CI' $Pal}
    $summary = Get-NightPrText $m
    $info=New-NightText ($summary -split '\r?\n')[0] $Pal.TitleFg 12
    [void]$CardsStack.Children.Add($info)
    $inspect=New-WorkButton (Get-WorkText 'GitHub kaydını ve koşuları incele' 'Inspect GitHub snapshot and checks') {
      [void](Show-WorkDocument 'GitHub' $summary)
    }.GetNewClosure() $Pal
    $inspect.HorizontalAlignment='Left';[void]$CardsStack.Children.Add($inspect)
  }
  if ($m.local) {Add-LinkedSessionCard $m.record $Pal $null $CardsStack $m.row.start $sections}
  elseif ($m.row.consult) {Add-RoboCardControls $CardsStack $m.row.context $Pal $true $sections}
  else {Add-RoboWorkCard $m.row.context $m.row.work $Pal $m.row.start $sections}
  if (!$ForActions) {Set-WorkDetailPresentation $CardsStack $Pal}
  return $CardsStack
}

function Get-NightPrText($m) {
  $p=$m.pr
  $status=if ($p.ciState) {$p.ciState} else {Get-WorkText 'bilinmiyor' 'unknown'}
  $lines=@("GitHub CI · $status", ($m.identity+' · '+$m.stamp),('Commit · '+$m.head))
  $lines+=@($p.failingChecks)+@($p.failingCheckUrls)+@($p.approvalRunUrls)
  foreach($thread in @($p.reviewThreads|Where-Object {$_ -and !$_.resolved -and !$_.outdated})) {
    $lines+=@("@$($thread.author) · $($thread.path) $($thread.line)",$thread.body,$thread.url)
  }
  if($null -eq $p -or !$p.reviewThreadsComplete){$lines+=Get-WorkText 'İnceleme konuşmalarının tümü doğrulanmadı.' 'Review thread coverage is incomplete.'}
  return (($lines|Where-Object {$_}) -join [Environment]::NewLine)
}

function Get-NightButtons($element) {
  if ($element -is [Windows.Controls.Button]) {$element; return}
  foreach ($child in [Windows.LogicalTreeHelper]::GetChildren($element)) {
    if ($child -is [Windows.DependencyObject]) {Get-NightButtons $child}
  }
}

function Set-NightSelected($Key,[bool]$Toggle=$true) {
  if ($Toggle -and $script:NightSelected -eq $Key) {$script:NightSelected=$null} else {$script:NightSelected=$Key}
  Update-HudView
}

function Invoke-NightPrimary($m,$Pal) {
  $code=$m.action.code
  if ($code -eq 'watch') {return}
  if ($code -eq 'localVerificationRetry') {Open-RoboLocalVerification $m.row.context $m.record $m.action.retryCheckedAt;return}
  if ($code -in @('lintCorrection','testedUpdate')) {
    $turn=Get-RoboLocalVerificationTurn $m.record $m.head
    $mode=if ($code -eq 'lintCorrection') {'lint-preview'} else {'update-preview'}
    if ($turn) {Start-RoboVerificationRead $m.row.context $m.record $turn $mode '' $true}
    return
  }
  if ($code -in @('localVerification','localVerificationStatus')) {Open-RoboLocalVerification $m.row.context $m.record;return}
  if ($code -eq 'inspectPatch') {
    Start-RoboWorkCommand $m.row.context 'inspect-pr-scope' @('--expected-handoff-id',$m.record.handoffId,'--expected-turn-id',$m.record.turnId,'--expected-sha',$m.head)
    return
  }
  if ($code -eq 'detail') {Set-NightSelected $m.key;return}
  if ($code -eq 'refreshPr') {Start-BackgroundSweep;return}
  if ($code -eq 'approvalMessage') {
    if($m.local){Invoke-NightLocalAction 'approval' $m.record $null;return}
    $url=@($m.pr.approvalRunUrls | Where-Object {$_ -match '^https://github\.com/'}) | Select-Object -First 1
    if (!$url) {Set-NightSelected $m.key $false;return}
    $message="Could you approve the CI run for $($m.record.repo)#$($m.pr.number) at $($m.head)? $url"
    [Windows.Clipboard]::SetText($message)
    return
  }
  if ($m.local) {
    if ($code -in @('continue','ci','review','conflict','evidence')) {Invoke-NightLocalAction $code $m.record $null -Recommendation $m.recommendation}
    else {Invoke-NightLocalAction $code $m.record $null}
    return
  }
  if ($code -eq 'Followup') {Open-RoboPrFollowup $m.row.context $m.record -Recommendation $m.recommendation;return}
  $tree=New-NightDetail $m $Pal $true
  $id=if ($code -eq 'Consult') {"RoboConsult-$($m.row.context.key)"} else {"RoboWork$code-$($m.row.context.key)"}
  $button=Get-NightButtons $tree | Where-Object {[Windows.Automation.AutomationProperties]::GetAutomationId($_) -ceq $id} | Select-Object -First 1
  if ($button -and $button.IsEnabled) {$button.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent));return}
  Set-NightSelected $m.key $false
}

function Show-NightMenu($anchor,$m,$Pal) {
  $menu=[Windows.Controls.ContextMenu]::new()
  $open=[Windows.Controls.MenuItem]::new();$open.Header=Get-WorkText 'Aç' 'Open'
  $send=[Windows.Controls.MenuItem]::new();$send.Header=Get-WorkText 'Görev ve yayın' 'Task and publication'
  $remove=[Windows.Controls.MenuItem]::new();$remove.Header=Get-WorkText 'Arşiv ve temizlik' 'Archive and cleanup'
  $expand=[Windows.Controls.MenuItem]::new();$expand.Header=Get-WorkText 'Kart ayrıntıları' 'Card details'
  $expand.Add_Click({Set-NightSelected $m.key $false}.GetNewClosure());[void]$open.Items.Add($expand)
  $tree=New-NightDetail $m $Pal $true
  $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  [void]$seen.Add([string]$m.action.label)
  foreach($b in (Get-NightButtons $tree)) {
    if($b.ContextMenu) {
      foreach($original in @($b.ContextMenu.Items)) {
        if($original -isnot [Windows.Controls.MenuItem]){continue}
        if(!$seen.Add([string]$original.Header)){continue}
        $b.ContextMenu.Items.Remove($original)
        $dest=if ($original.Header -match 'Arşiv|temizle|[Aa]rchive|[Cc]lean') {$remove}
          elseif ($original.Header -match 'aç$|incele$|[Oo]pen |[Ii]nspect ') {$open} else {$send}
        [void]$dest.Items.Add($original)
      }
    } elseif ($b.Content -is [string]) {
      $id=[Windows.Automation.AutomationProperties]::GetAutomationId($b)
      if ($id -ceq "RoboWork$($m.action.code)-$($m.row.context.key)" -and $m.action.code -ne 'Followup') {continue}
      if (!$seen.Add([string]$b.Content)) {continue}
      $dest=if($id -match 'Inspect|Diff|OpenPr|Chat-|ChatUrl-|BlockerReply-|PrStatus' -or $b.Content -match 'incele$|[Ii]nspect |göster$| aç$|[Vv]iew |[Oo]pen ') {$open} else {$send}
      $item=[Windows.Controls.MenuItem]::new();$item.Header=$b.Content;$item.IsEnabled=$b.IsEnabled
      $item.Add_Click({
        # Menu-producing buttons need a visible placement target.
        if ($id -match 'Takeover-') {Show-RoboTakeoverMenu $anchor $m.row.context $m.record}
        else {$b.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))}
      }.GetNewClosure())
      [void]$dest.Items.Add($item)
    }
  }
  foreach($group in @($open,$send,$remove)){if ($group.Items.Count) {[void]$menu.Items.Add($group)}}
  $menu.PlacementTarget=$anchor;$menu.IsOpen=$true
}

function Add-NightCard($Panel,$m,$Pal,[bool]$Condensed=$false) {
  $selected=$script:NightSelected -ceq $m.key
  $frame=[Windows.Controls.Border]::new()
  $frame.CornerRadius=[Windows.CornerRadius]::new(8)
  $frame.BorderThickness=[Windows.Thickness]::new($(if($selected){2}else{1}))
  $frame.BorderBrush=ConvertFrom-BrushHex $(if($selected){$Pal.PrimaryBtnBorder}else{$Pal.RowBorder})
  $frame.Background=ConvertFrom-BrushHex $Pal.RowBg
  $frame.Padding=[Windows.Thickness]::new(10,7,10,7);$frame.Margin=[Windows.Thickness]::new(0,0,0,7)
  [Windows.Automation.AutomationProperties]::SetAutomationId($frame,('NightCard-'+$m.key))
  $stack=[Windows.Controls.StackPanel]::new();$frame.Child=$stack
  $header=[Windows.Controls.DockPanel]::new()
  $badge=if ($m.mine) {New-BadgePill $m.owner $Pal.BadgeGoldBg $Pal.BadgeGoldBorder $Pal.BadgeGoldFg}
    else {New-BadgePill $m.owner $Pal.RowBg $Pal.RowBorder $Pal.SubFg}
  $badge.Margin=[Windows.Thickness]::new(0,0,6,0)
  [void]$header.Children.Add($badge)
  $opened=if($m.row.start){$m.row.start.ToLocalTime().ToString('dd MMM HH:mm')}else{'—'}
  $time=New-NightText $opened $Pal.SubFg 11; $time.ToolTip=Format-HudWorkStart $m.row.start
  [Windows.Controls.DockPanel]::SetDock($time,'Right');[void]$header.Children.Add($time)
  [void]$header.Children.Add((New-NightText $m.identity $Pal.SubFg 11 $true))
  $toggle=[Windows.Controls.Button]::new();$toggle.Content=$header;$toggle.HorizontalContentAlignment='Stretch'
  $toggle.Background=[Windows.Media.Brushes]::Transparent;$toggle.BorderThickness=[Windows.Thickness]::new(0)
  $key=$m.key;$toggle.Add_Click({Set-NightSelected $key}.GetNewClosure());$toggle.ToolTip=$m.title
  [Windows.Automation.AutomationProperties]::SetAutomationId($toggle,('NightExpand-'+$key))
  [Windows.Automation.AutomationProperties]::SetName($toggle,($m.identity+' '+$m.title))
  [void]$stack.Children.Add($toggle)
  if (!$Condensed -or $selected) {
    $title=New-NightText $m.title $Pal.TitleFg 14 $true;$title.FontWeight='SemiBold';[void]$stack.Children.Add($title)
    [void]$stack.Children.Add((New-NightText $m.event $Pal.TitleFg 12 $true))
    [void]$stack.Children.Add((New-NightText $m.parallel $Pal.SubFg 11 $true))
  }
  $guide=New-NightText '' $Pal.TitleFg 12
  $label=[Windows.Documents.Run]::new($m.recommendationSource+' · ');$label.FontWeight='SemiBold'
  [void]$guide.Inlines.Add($label);[void]$guide.Inlines.Add([Windows.Documents.Run]::new([string]$m.recommendation))
  $guide.Margin=[Windows.Thickness]::new(0,3,0,4)
  [Windows.Automation.AutomationProperties]::SetAutomationId($guide,('NightRecommendation-'+$key))
  [Windows.Automation.AutomationProperties]::SetName($guide,($m.recommendationSource+' · '+$m.recommendation))
  [void]$stack.Children.Add($guide)
  if (!$Condensed -or $selected) {
    if ($m.previousCandidateNote) {[void]$stack.Children.Add((New-NightText $m.previousCandidateNote $Pal.SubFg 11))}
    $bar=[Windows.Controls.WrapPanel]::new()
    $ctx=$m.row.context
    $pickerState=if ($ctx.key -and $script:VerificationPreviews) {$script:VerificationPreviews[$ctx.key]}
    if ($pickerState) {
      $turn=Get-RoboLocalVerificationTurn $m.record $m.head
      if (!$turn -or $pickerState.turnId -cne $turn.turnId -or $pickerState.sha -cne $turn.reportedCandidateSha -or
          $turn.localVerification.requestId -cne $pickerState.requestId -or $m.action.code -notin @('localVerification','localVerificationRetry')) {
        $script:VerificationPreviews.Remove($ctx.key);$pickerState=$null
      }
    }
    if ($pickerState) {Add-VerificationPicker $stack $ctx $pickerState $Pal} else {
    $cta=New-WorkButton $m.action.label {Invoke-NightPrimary $m $Pal}.GetNewClosure() $Pal
    [Windows.Automation.AutomationProperties]::SetAutomationId($cta,('NightPrimary-'+$key))
    $cta.MinHeight=30;$cta.FontSize=12;$cta.Padding=[Windows.Thickness]::new(9,3,9,3)
    if ($m.action.code -eq 'watch') {$cta.IsEnabled=$false}
    if ($m.mine) {Set-StyledButton $cta $Pal.PrimaryBtnBg $Pal.PrimaryBtnBorder $Pal.PrimaryBtnFg}
    [void]$bar.Children.Add($cta)
    $effect=New-NightText $m.action.effect $Pal.SubFg 11;$effect.VerticalAlignment='Center';$effect.Margin=[Windows.Thickness]::new(1,0,7,0);[void]$bar.Children.Add($effect)
    }
    $more=New-WorkButton (Get-WorkText 'İşlemler ▾' 'Actions ▾') {param($sender,$e) Show-NightMenu $sender $m $Pal}.GetNewClosure() $Pal
    [Windows.Automation.AutomationProperties]::SetAutomationId($more,('NightMenu-'+$key))
    [void]$bar.Children.Add($more);[void]$stack.Children.Add($bar)
  }
  [void]$Panel.Children.Add($frame)
}

function Add-NightRows($Rows,$Pal) {
  $models=@(foreach ($row in (Sort-HudWorkRows $Rows)) {Get-NightWorkModel $row})
  if (!$SavePreview -and $null -ne $script:LocalVerificationWatches) {
    foreach ($m in $models) {
      if ($m.action.code -ne 'localVerificationStatus') {continue}
      $turn=@($m.record.followups | Where-Object {$_}) | Select-Object -Last 1
      $key=$m.row.context.key
      if ($turn.localVerification.phase -in @('starting','running') -and $key -and
          !$script:LocalVerificationJobs.ContainsKey("$key/status") -and !$script:LocalVerificationWatches.ContainsKey($key)) {
        $script:LocalVerificationWatches[$key]=@{context=$m.row.context;turn=$turn.turnId;due=[datetime]::UtcNow.AddSeconds(15)}
      }
    }
  }
  Set-GuidancePrRefreshQueue $models
  $mine=@($models|Where-Object mine).Count
  $tabs=[Windows.Controls.WrapPanel]::new();$tabs.Margin=[Windows.Thickness]::new(0,2,0,7)
  foreach ($pair in @(@('mine',(Get-WorkText 'Sende' 'Yours'),$mine),@('waiting',(Get-WorkText 'Bekleyen' 'Waiting'),($models.Count-$mine)),@('all',(Get-WorkText 'Tümü' 'All'),$models.Count))) {
    $filter=$pair[0]
    $b=New-WorkButton ("$($pair[1]) $($pair[2])") {Set-NightFilter $filter}.GetNewClosure() $Pal
    [Windows.Automation.AutomationProperties]::SetAutomationId($b,('NightFilter-'+$filter))
    $b.FontSize=12
    if($script:NightFilter -eq $filter){Set-StyledButton $b $Pal.RowBg $Pal.PrimaryBtnBorder $Pal.TitleFg}
    [void]$tabs.Children.Add($b)
  }
  [void]$CardsStack.Children.Add($tabs)
  $visible=@($models|Where-Object {$script:NightFilter -eq 'all' -or ($script:NightFilter -eq 'mine') -eq $_.mine})
  $script:NightVisibleKeys=@($visible|ForEach-Object key)
  $selected=$visible|Where-Object key -eq $script:NightSelected|Select-Object -First 1
  $list=$CardsStack
  $wide=$selected -and $Window.ActualWidth -ge 900
  if ($wide) {
    $grid=[Windows.Controls.Grid]::new()
    foreach($weight in 2,3){$col=[Windows.Controls.ColumnDefinition]::new();$col.Width=[Windows.GridLength]::new($weight,'Star');[void]$grid.ColumnDefinitions.Add($col)}
    $list=[Windows.Controls.StackPanel]::new();$list.Margin=[Windows.Thickness]::new(0,0,8,0);[void]$grid.Children.Add($list)
    $detail=New-NightDetail $selected $Pal;[Windows.Controls.Grid]::SetColumn($detail,1);[void]$grid.Children.Add($detail)
    [void]$CardsStack.Children.Add($grid)
  }
  foreach($m in $visible) {
    Add-NightCard $list $m $Pal ($null -ne $selected -and !$wide)
    if ($selected -and $selected.key -eq $m.key -and !$wide) {[void]$list.Children.Add((New-NightDetail $m $Pal))}
    if ($m.row.work) {
      $follow=@($m.row.work.followups|Where-Object {$_})|Select-Object -Last 1
      Set-RoboRecordWatch $script:RoboWorkWatch $m.row.context 'robo-work' ($m.row.work.phase -in @('pending','uncertain') -or ($follow -and !(Test-RoboFollowupReady $follow)) -or $null -ne $script:RoboWorkJobs[$m.row.context.key])
    }
  }
  if(!$visible.Count){[void]$list.Children.Add((New-NightText (Get-WorkText 'Bu görünümde iş yok.' 'No work in this view.') $Pal.SubFg))}
}

function Set-NightFilter($Name) {$script:NightFilter=$Name;$script:NightSelected=$null;Update-HudView}
function Switch-NightRadar {
  $script:NightHome=!$script:NightHome
  if (!$script:NightHome) {$script:ActiveFilter='CAND'}
  Update-HudView
}
