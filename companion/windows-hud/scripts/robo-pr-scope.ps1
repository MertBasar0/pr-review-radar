function Show-RoboPrScope($Context,$Result) {
  $s=$Result.scope
  $work=$Result.work
  $guidance=Get-RoboPrGuidance $work $s.to
  if (!$s -or $guidance.stage -ne 'published' -or $s.from -cne $work.prStatus.roboProof.verifiedHeadSha -or $s.to -cne $work.prStatus.headSha) {return}
  $lines=@(
    $guidance.history
    (Get-WorkText "GitHub’da güncel PR · $($s.to.Substring(0,8)) · $($s.currentCount) dosya" "Current GitHub PR · $($s.to.Substring(0,8)) · $($s.currentCount) files")
  )
  # A filename is data even if it contains a newline or other formatting character.
  foreach ($group in @(
    @{label=(Get-WorkText 'PR kapsamına eklenen yollar' 'Paths added to the PR scope');entries=$s.added}
    @{label=(Get-WorkText 'PR kapsamından çıkan yollar' 'Paths removed from the PR scope');entries=$s.removed}
    @{label=(Get-WorkText 'İlk yayından sonra değişen özgün dosyalar' 'Original files changed since publication');entries=$s.changedOriginal}
  )) {
    if ($group.entries.Count) {
      $lines += ''; $lines += $group.label
      $lines += @($group.entries | ForEach-Object {([string]$_ -replace '[\p{Cc}\p{Cf}]','�')})
    }
  }
  if (!$s.direct) {$lines += Get-WorkText 'Güncel dal ilk yayından doğrudan ilerlemiyor. Sonraki değişiklikleri karşılaştırma bağlantısından inceleyebilirsin.' 'The current branch does not descend from the first publication. Inspect the comparison link for its history.'}
  elseif (!$s.historyComplete -or !$s.fileListComplete) {$lines += Get-WorkText 'GitHub karşılaştırmanın yalnızca bir bölümünü döndürdü.' 'GitHub returned only part of this comparison.'}
  if ($s.commits.Count) {
    $lines += ''; $lines += Get-WorkText 'Sonraki commit ve yazar kayıtları' 'Subsequent commits and GitHub authors'
    foreach ($commit in $s.commits) {
      $who=if ($commit.author) {'@'+$commit.author} else {Get-WorkText 'yazar hesabı bilinmiyor' 'author account unknown'}
      $lines+=$commit.sha.Substring(0,8)+' · '+$who
    }
    if ($s.totalCommits -gt $s.commits.Count) {$lines += Get-WorkText 'Komitlerin devamı karşılaştırma bağlantısında.' 'More commits appear in the comparison link.'}
  }
  $lines += ''; $lines += $s.compareUrl
  $canAsk=$guidance.task -and (Test-RoboRootFollowupReady $work) -and (Test-RoboFollowupReady (@($work.followups | Where-Object {$_}) | Select-Object -Last 1))
  $button=if ($canAsk) {Get-WorkText 'Robo için soru hazırla…' 'Draft a question for Robo…'} else {''}
  $choice=Show-WorkDocument "PR #$($s.number) · $($s.from.Substring(0,8)) → $($s.to.Substring(0,8))" ($lines -join [Environment]::NewLine) $button
  if ($canAsk -and $null -ne $choice) {
    $current=Read-RoboWorkRecord $Context
    if ($current.handoffId -cne $work.handoffId -or $current.turnId -cne $work.turnId -or $current.prStatus.headSha -cne $s.to) {
      [void](Show-WorkDocument 'Robo' (Get-WorkText 'Karşılaştırma açıkken iş değişti. Güncel kartı açın.' 'The work changed while this comparison was open. Open the current card.'))
      return
    }
    $source=@{kind='scope';sourceId=$s.from;revision=$s.to;url=$s.url}
    Open-RoboPrFollowup $Context $current -Recommendation ($guidance.task + [Environment]::NewLine + $s.compareUrl) -RecommendedSource $source
  }
}
