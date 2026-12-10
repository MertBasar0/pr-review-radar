# A historic publication receipt and the current PR are two distinct observations.
function Test-RoboGuidanceFiles($Left,$Right) {
  if ($Left -isnot [array] -or $Right -isnot [array] -or !$Left.Count -or $Left.Count -ne $Right.Count) {return $false}
  $names=[Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  foreach ($name in $Left) {
    if ($name -isnot [string] -or !$name -or !$names.Add($name)) {return $false}
  }
  foreach ($name in $Right) {
    if ($name -isnot [string] -or !$names.Remove($name)) {return $false}
  }
  return ($names.Count -eq 0)
}

function Get-RoboPrGuidance($Work,[string]$ObservedHead='') {
  if (!$Work -or !$Work.handoffId -or !$Work.turnId -or !$Work.targetId) {return}
  $sha='^[a-f0-9]{40}$'
  $pr=$Work.prStatus
  $proof=$pr.roboProof
  $candidate=$Work.candidate
  $local=$candidate.sha -cmatch $sha -and $candidate.treeSha -cmatch $sha -and $candidate.baseSha -cmatch $sha -and
    $candidate.baseSha -ceq $Work.baseSha -and $candidate.files -is [array] -and $candidate.files.Count -gt 0
  $published=$proof -and $pr.authorId -eq 309084314 -and $pr.author -eq 'roboclaw-bot' -and
    $proof.handoffId -ceq $Work.handoffId -and $proof.turnId -ceq $Work.turnId -and
    $proof.repo -eq $Work.repo -and $proof.issueNumber -eq $Work.issueNumber -and
    $pr.number -gt 0 -and $proof.number -eq $pr.number -and $pr.url -eq "https://github.com/$($Work.repo)/pull/$($pr.number)" -and
    $proof.baseSha -cmatch $sha -and $proof.baseSha -ceq $Work.baseSha -and $proof.tree -cmatch $sha -and
    $proof.verifiedHeadSha -cmatch $sha -and $proof.verifiedAt -and (Test-RoboGuidanceFiles $proof.files $proof.files) -and
    (!$candidate -or ($local -and $candidate.treeSha -ceq $proof.tree -and (Test-RoboGuidanceFiles $candidate.files $proof.files)))
  $result=@{stage='';history='';current='';action='';task='';recommendation=''}
  if ($published) {
    $original=$proof.verifiedHeadSha.Substring(0,8)
    $count=$proof.files.Count
    $when=[datetimeoffset]::MinValue
    if ($proof.verifiedAt -is [datetime] -or $proof.verifiedAt -is [datetimeoffset]) {$when=[datetimeoffset]$proof.verifiedAt}
    elseif (![datetimeoffset]::TryParse([string]$proof.verifiedAt,[ref]$when)) {return}
    $date=$when.ToLocalTime().ToString('d MMM HH:mm')
    $result.stage='published'
    $result.history=Get-WorkText "Robo $count dosyalık yamayı PR #$($pr.number) olarak yayımladı · $original · $date" "Robo published the $count-file patch as PR #$($pr.number) · $original · $date"
    if (($ObservedHead -and $ObservedHead -cne $pr.headSha) -or $pr.headSha -cnotmatch $sha) {
      $result.current=Get-WorkText 'Güncel PR ucu için karşılaştırma bekleniyor.' 'Waiting for a comparison at the current PR head.'
      return $result
    }
    $head=$pr.headSha.Substring(0,8)
    if ($true -eq $pr.approvedPatch) {
      $result.current=Get-WorkText "GitHub’daki yama ilk onayla eşleşiyor · $head" "GitHub patch matches the original approval · $head"
      return $result
    }
    if ($null -ne $pr.changedFiles -and $pr.changedFiles -ne $count) {
      $result.current=Get-WorkText "İlk yayında $count dosya vardı. GitHub’daki $head sürümünde $($pr.changedFiles) dosya var." "The initial publication covered $count files. GitHub shows $($pr.changedFiles) at $head."
    } else {
      $result.current=Get-WorkText "$head için ilk onayla birebir eşleşme doğrulanmadı." "An exact match to the initial approval has not been verified for $head."
    }
    if ($pr.state -ne 'open') {return $result}
    $result.action='inspect-patch'
    $result.recommendation=Get-WorkText "İlk yayını güncel PR farkıyla karşılaştır. Robo ilk yamayı zaten yayımladı." "Compare the initial publication with the current PR diff. Robo already published the original patch."
    $result.task=Get-WorkText "PR #$($pr.number) için salt okunur karşılaştırma yap. İlk onaylı yayın $($proof.verifiedHeadSha), incelenecek PR ucu $($pr.headSha). İlk yayındaki $count dosyaya göre hangi yollar eklendi, kaldırıldı veya içerikleri değişti? İki commit arasındaki farkı ve güncel PR’ın hedef dalla farkını ayrı kontrol et. Sonraki commit’lerin yazarlarını, ilgili testleri ve yeni bir işlem gerekip gerekmediğini kanıt bağlantılarıyla bildir. Dosya değiştirme, push yapma, PR veya yorum açma." "Perform a read-only comparison for PR #$($pr.number). The original approved publication was $($proof.verifiedHeadSha) and the PR head to inspect is $($pr.headSha). Which paths were added, removed or modified relative to the original $count files? Check the changes between the two commits and the current PR diff against its base separately. Identify the authors of subsequent commits, relevant tests, and any action still needed with evidence links. Do not edit files, push or post a PR or comment."
    return $result
  }
  if (!$local) {return}
  $short=$candidate.sha.Substring(0,8)
  $result.stage='local'
  $result.history=Get-WorkText "Robo’nun hazırladığı $($candidate.files.Count) dosyalık aday yerelde doğrulandı · $short" "Robo's $($candidate.files.Count)-file candidate was verified locally · $short"
  $result.current=Get-WorkText 'Bu adayın Robo tarafından yayımlandığını doğrulayan bir kayıt yok.' 'A publication by Robo has not been verified for this candidate.'
  foreach ($transfer in @($Work.operatorPublication,$Work.managedPublication)) {
    if (!$transfer -or $transfer.repo -ne $Work.repo -or $transfer.issueNumber -ne $Work.issueNumber -or
        $transfer.targetId -cne $Work.targetId -or $transfer.treeSha -cne $candidate.treeSha -or $transfer.baseSha -cne $Work.baseSha) {continue}
    if ($transfer.marker) {
      if ($transfer.handoffId -cne $Work.handoffId -or $transfer.turnId -cne $Work.turnId -or !(Test-RoboGuidanceFiles $transfer.files $candidate.files)) {continue}
    } elseif ($transfer.parentHandoffId -cne $Work.handoffId -or $transfer.sourceTurnId -cne $Work.turnId -or $transfer.sourceSha -cne $candidate.sha) {continue}
    if ($transfer.phase -eq 'reported' -and $transfer.reportedPrUrl) {
      $result.stage='reported'
      $result.current=Get-WorkText "Robo bir PR bildirdi. İlk yayının bu adayla eşleşmesi GitHub’dan doğrulanmalı." 'Robo reported a PR. Verify the initial publication against this candidate on GitHub.'
    } elseif ($transfer.phase -eq 'sent') {
      $result.stage='authorized'
      $result.current=Get-WorkText 'Onaylı yayın talimatı Robo sohbetine ulaştı. PR sonucu bekleniyor.' 'The approved publication instruction reached Robo. Waiting for the PR result.'
    } elseif ($transfer.approvedTurnId -and $transfer.approvedSha -ceq $candidate.sha) {
      $result.stage='authorized'
      $result.current=Get-WorkText "Bu aday için yayın onayı kayıtlı. GitHub’daki PR sonucu bekleniyor." 'Publication approval is recorded for this candidate. Waiting for the GitHub result.'
    } elseif ($transfer.phase -eq 'gate') {
      $result.stage='prepared'
      $result.current=Get-WorkText 'Robo yayın adayını doğruladı. Yayın için kullanıcı onayı bekleniyor.' 'Robo verified the publication candidate. Waiting for your approval to publish.'
    } elseif ($transfer.phase -in @('preparing','prepared','pending','manual')) {
      $result.stage='prepared'
      $result.current=Get-WorkText "Robo için yayın hazırlığı kaydedildi. GitHub’da yayımlanmış bir PR henüz doğrulanmadı." 'Publication preparation for Robo is recorded. A published PR has yet to be verified on GitHub.'
    } else {
      $result.stage='uncertain'
      $result.current=Get-WorkText 'Yayın devrinin sonucu belirsiz. Aynı talimatı yinelemeden mevcut turu kontrol et.' 'The handoff outcome is uncertain. Inspect the existing turn before repeating the instruction.'
    }
    return $result
  }
  return $result
}
