# Render the PR and its local issue session in one card.
. (Join-Path $PSScriptRoot 'robo-consult.ps1')
function Get-LocalWorkRows($Sessions) {
  foreach ($session in $Sessions) {
    if ($session) {
      @{
        key = "local/$($session.repo)#$($session.issueNumber)"
        start = Get-HudWorkStart $session 'local'
        session = $session
      }
    }
  }
}

function Open-RadarWorkRow([string]$Key) {
  $script:NightHome=$true
  $script:NightFilter='all'
  Set-NightSelected $Key $false
}

function Add-RadarWorkLink($Row,$Pal,$Item=$null) {
  $model=Get-NightWorkModel $Row
  $frame=[Windows.Controls.Border]::new()
  $frame.Background=ConvertFrom-BrushHex $Pal.RowBg
  $frame.BorderBrush=ConvertFrom-BrushHex $Pal.RowBorder
  $frame.BorderThickness=[Windows.Thickness]::new(1)
  $frame.CornerRadius=[Windows.CornerRadius]::new(7)
  $frame.Padding=[Windows.Thickness]::new(8,5,8,6)
  $frame.Margin=[Windows.Thickness]::new(0,0,0,5)
  $stack=[Windows.Controls.StackPanel]::new();$frame.Child=$stack
  [void]$stack.Children.Add((New-NightText ($model.identity+' · '+$model.title) $Pal.TitleFg 13))
  [void]$stack.Children.Add((New-NightText (Format-HudWorkStart $Row.start) $Pal.SubFg 11))
  if ($model.recommendation) {
    [void]$stack.Children.Add((New-NightText ($model.recommendationSource+' · '+$model.recommendation) $Pal.TitleFg 12))
  }
  $key=$model.key
  $open=New-WorkButton (Get-WorkText 'İşi aç' 'Open work') {Open-RadarWorkRow $key}.GetNewClosure() $Pal
  $open.HorizontalAlignment='Left'
  [Windows.Automation.AutomationProperties]::SetAutomationId($open,('RadarWork-'+$key))
  [void]$stack.Children.Add($open)
  if ($Item.ownership -eq 'authored' -and $model.pr.state -notin @('MERGED','CLOSED')) {Add-RoboPrWorkControl $stack $Item $Pal}
  [void]$CardsStack.Children.Add($frame)
  if ($Row.work) {
    $last=$Row.work.followups | Select-Object -Last 1
    $pending=$Row.work.phase -in @('pending','uncertain') -or ($last -and !(Test-RoboFollowupReady $last)) -or $script:RoboWorkJobs.ContainsKey($Row.context.key) -or
      (($Row.work.operatorPublication -or $Row.work.managedPublication) -and !$Row.work.prStatus)
    Set-RoboRecordWatch $script:RoboWorkWatch $Row.context 'robo-work' $pending
  } elseif ($Row.consult) {
    Set-RoboRecordWatch $script:RoboConsultWatch $Row.context 'robo-consults' ($Row.consult.phase -in @('pending','uncertain') -or $script:RoboJobs.ContainsKey($Row.context.key))
  }
}

function Add-LinkedSessionCard($Sess, $Pal, $Item, $Panel = $CardsStack, $Start = (Get-HudWorkStart $Sess 'local'), [bool]$DetailSections=$false) {
  $observed = Get-ObservedPR $Sess
  $terminal = $observed.state -in @('MERGED','CLOSED')
  $heading = "$($Sess.repo) #$($Sess.issueNumber)"
  if ($Sess.prNumber) { $heading += "  ·  PR #$($Sess.prNumber)" }
  $heading += '  ·  ' + (Get-WorkText 'Yerel ajan' 'Local agent')
  $border = [System.Windows.Controls.Border]::new()
  $border.Background = ConvertFrom-BrushHex $Pal.RowBg
  $border.BorderBrush = ConvertFrom-BrushHex $Pal.RowBorder
  $border.BorderThickness = [System.Windows.Thickness]::new(1)
  $border.CornerRadius = [System.Windows.CornerRadius]::new(7)
  $border.Padding = [System.Windows.Thickness]::new(8,5,8,6)
  $border.Margin = [System.Windows.Thickness]::new(0,0,0,5)
  $stack = [System.Windows.Controls.StackPanel]::new()
  $border.Child = $stack
  $sectionState=@{last=''}
  $sectionTitle=Get-WorkText 'İş kaydı' 'Work record'
  function Add-Note([string]$Text, [string]$Color, [bool]$Emphasis=$false) {
    if (!$Text) { return }
    if ($DetailSections -and $sectionTitle -and $sectionState.last -ne $sectionTitle) {
      Add-WorkDetailHeading $stack $sectionTitle $Pal
      $sectionState.last=$sectionTitle
    }
    $tb = [System.Windows.Controls.TextBlock]::new()
    $tb.Text=$Text
    $tb.Foreground=ConvertFrom-BrushHex $Color
    $tb.TextWrapping='Wrap'
    if($Emphasis) { $tb.FontWeight='SemiBold' }
    [void]$stack.Children.Add($tb)
  }
  Add-Note $heading $Pal.TitleFg $true
  Add-Note (Format-HudWorkStart $Start) $Pal.SubFg
  $title = if($Item.untrustedTitle){$Item.untrustedTitle}else{$observed.title}
  Add-Note $title $Pal.TitleFg
  $state = switch ($observed.state) {
    'OPEN' { Get-WorkText 'PR açık' 'Open PR' }
    'CLOSED' { Get-WorkText 'Birleştirilmeden kapatıldı' 'Closed without merging' }
    'MERGED' { Get-WorkText 'Birleştirildi' 'Merged' }
    default { if ($Sess.prNumber) { Get-WorkText 'PR durumu doğrulanmadı' 'PR state unverified' } }
  }
  $phase = switch ($Sess.phase) {
    'verification_pending' { Get-WorkText 'Git doğrulaması bekliyor' 'Awaiting Git verification' }
    'uncertain' { Get-WorkText 'Tur sonucu belirsiz' 'Turn outcome uncertain' }
    'running' { Get-WorkText 'Ajan çalışıyor' 'Agent working' }
    'starting' { Get-WorkText 'Ajan başlatılıyor' 'Agent starting' }
    'settled' { Get-WorkText 'Tur tamamlandı' 'Turn completed' }
    'failed' { Get-WorkText 'Turda hata' 'Turn failed' }
    'stopped' { Get-WorkText 'Yerel izleme durdu' 'Local monitoring stopped' }
    'published' { if (!$terminal) { Get-WorkText 'Komut bekliyor' 'Awaiting instruction' } }
  }
  $turn = if ($Sess.turnNumber -gt 0) { (Get-WorkText 'Tur' 'Turn') + " $($Sess.turnNumber)" }
  Add-Note ((@($state,$phase,$turn)|Where-Object {$_}) -join '  ·  ') $Pal.SubFg
  if ($observed.verifiedAt) {
    $head = if ($observed.headRefOid -match '^[a-f0-9]{40}$') { ' · '+$observed.headRefOid.Substring(0,8) } else { '' }
    $when = Format-RelativeAge $observed.verifiedAt
    Add-Note ((Get-WorkText 'Son PR kontrolü' 'Last PR check')+" $when"+$head) $Pal.SubFg
  }
  if ($Sess.headSha -match '^[a-f0-9]{40}$' -and $observed.headRefOid -and $Sess.headSha -ne $observed.headRefOid) {
    Add-Note ((Get-WorkText 'Ajanın aday commit kimliği' 'Agent candidate')+' '+$Sess.headSha.Substring(0,8)) $Pal.AccentGold
  }
  $sectionTitle=Get-WorkText 'Son ajan raporu' 'Latest agent report'
  Add-Note $Sess.summary $Pal.TitleFg
  if (Test-SessionVerificationPending $Sess) {
    $reason=@($Sess.verificationError,$Sess.verificationNotes,$Sess.directiveReason) | Where-Object {$_} | Select-Object -First 1
    if ($reason) {Add-Note ([string]$reason) $Pal.SubFg}
  }
  $sectionTitle=Get-WorkText 'İnceleme ve CI' 'Review and CI'
  if($observed.latestExternalComment.excerpt) {Add-Note ("@$($observed.latestExternalComment.author) · "+$observed.latestExternalComment.excerpt) $Pal.SubFg}
  if($observed.failingChecks){Add-Note ((Get-WorkText 'Başarısız CI' 'Failing CI')+' · '+($observed.failingChecks -join ', ')) $Pal.AccentFail}
  if($observed.actionRequiredCount) { Add-Note ((Get-WorkText 'CI onayı bekleyen çalıştırma' 'CI runs awaiting approval') + " $($observed.actionRequiredCount)") $Pal.AccentGold }
  $receipt = Get-OperatorReceipt $Sess $observed
  if ($receipt) {
    $label=switch($receipt.reviewStage) {
      'sent' { Get-WorkText 'Yeniden inceleme yorumu gönderildi' 'Re-review comment posted' }
      'queued' { Get-WorkText 'Yeniden inceleme sırada' 'Re-review queued' }
      'completed' { Get-WorkText 'Yeniden inceleme tamamlandı' 'Re-review completed' }
      default { Get-WorkText 'İnceleme bekleniyor' 'Awaiting review' }
    }
    Add-Note ($label+' · '+(Format-RelativeAge $receipt.sentAt)) $Pal.SubFg
  }
  $issueContext = New-RoboCardContext $Sess.repo $Sess.issueNumber 'issue' $Sess.prNumber $title $observed.headRefOid
  # A PR may already have its own consultation from before it acquired a local issue handoff.
  $prContext = New-RoboCardContext $Sess.repo $Sess.prNumber 'pr' 0 $title $observed.headRefOid
  $priorPr = Read-RoboCardRecord $prContext
  if (-not $priorPr -or (Read-RoboCardRecord $issueContext)) { Add-RoboCardControls $stack $issueContext $Pal $false $DetailSections }
  if ($priorPr) { Add-RoboCardControls $stack $prContext $Pal $false $DetailSections }
  if ($Item.ownership -eq 'authored' -and !$terminal) { Add-RoboPrWorkControl $stack $Item $Pal }
  $buttons=[System.Windows.Controls.WrapPanel]::new()
  [void]$stack.Children.Add($buttons)
  function Add-Action($label,$code,$callback) {
    $button=New-WorkButton $label $callback $Pal
    [Windows.Automation.AutomationProperties]::SetAutomationId($button,"LocalWork$code-$($Sess.issueNumber)")
    [void]$buttons.Children.Add($button)
  }
  if (!$terminal -and $Sess.handoffId) {
    if(Test-SessionVerificationPending $Sess) {Add-Action (Get-WorkText 'Doğrulamayı dene' 'Retry verification') 'Verify' {Invoke-NightLocalAction 'verify' $Sess $Item}.GetNewClosure()}
    elseif($Sess.phase -in @('published','settled','failed','stopped')) {
      Add-Action (Get-WorkText 'Devam' 'Continue') 'Continue' {Invoke-NightLocalAction 'continue' $Sess $Item}.GetNewClosure()
      if(!$Sess.prNumber -and $Sess.phase -eq 'settled' -and (!$Sess.verificationState -or $Sess.verificationState -eq 'verified')){Add-Action (Get-WorkText 'PR aç' 'Open PR') 'Publish' {Open-Stage2Dialog $Sess 'publish';Update-HudView}.GetNewClosure()}
    }
  }
  $menu=Get-SessionMenu $Sess $Item $observed
  $progress=Get-LifecycleProgress 'local' $Sess
  $label=if ($progress) {$progress} else {Get-WorkText 'İşlemler' 'Actions'}
  $more=New-WorkButton $label {param($sender,$event) $sender.ContextMenu.PlacementTarget=$sender; $sender.ContextMenu.IsOpen=$true} $Pal
  $more.IsEnabled=-not $progress
  $more.ContextMenu=$menu
  if ($Sess.prNumber -and $Sess.repo -match '^[\w.-]+/[\w.-]+$') {
    $url = "https://github.com/$($Sess.repo)/pull/$([int]$Sess.prNumber)"
    $link = [System.Windows.Controls.MenuItem]::new()
    $link.Header = Get-WorkText "PR #$($Sess.prNumber) GitHub’da aç" "Open PR #$($Sess.prNumber) in GitHub"
    $link.Add_Click({ Start-Process $url }.GetNewClosure())
    [void]$menu.Items.Add($link)
  }
  if ($receipt.url -match '^https://github\.com/') {
    $receiptUrl = [string]$receipt.url
    $sent = [System.Windows.Controls.MenuItem]::new()
    $sent.Header = Get-WorkText 'Gönderilen yorumu aç' 'Open posted comment'
    $sent.Add_Click({ Start-Process $receiptUrl }.GetNewClosure())
    [void]$menu.Items.Add($sent)
  }
  [void]$buttons.Children.Add($more)
  [void]$Panel.Children.Add($border)
}
