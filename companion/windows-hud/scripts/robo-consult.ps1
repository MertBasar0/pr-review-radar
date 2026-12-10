# Each consultation belongs to one repository item, independently of its implementation handoff.
$script:RoboJobs = @{}
$script:RoboErrors = @{}
$script:RoboConsultWatch = @{}

# The worker owns the browser connection. The dispatcher only watches local record timestamps.
function Set-RoboRecordWatch($Watch, $Context, $Directory, [bool]$Active) {
  if (-not $Active) { $Watch.Remove($Context.key); return }
  if (-not $Watch.ContainsKey($Context.key)) {
    $Watch[$Context.key] = @{
      path = Join-Path $StateDir ($Directory + '/' + $Context.key + '.json')
      next = [datetime]::MinValue
      stamp = $null
    }
  }
}

function Test-RoboRecordChanges($Watch) {
  $changed = $false
  $now = [datetime]::UtcNow
  foreach ($entry in $Watch.Values) {
    if ($now -lt $entry.next) { continue }
    $entry.next = $now.AddSeconds(2)
    $stamp = [IO.File]::GetLastWriteTimeUtc($entry.path)
    if ($stamp -ne $entry.stamp) { $entry.stamp = $stamp; $changed = $true }
  }
  return $changed
}

function Get-RoboPendingText($State) {
  switch ($State.dispatchState) {
    'prepared' { Get-WorkText 'Görev kaydedildi, gönderim bekleniyor.' 'Task saved, awaiting delivery.' }
    'dispatch_pending' { Get-WorkText 'Gönderim henüz doğrulanmadı.' 'Delivery is not yet confirmed.' }
    'dispatched' { Get-WorkText 'Robo yanıtı bekleniyor…' 'Waiting for Robo…' }
    default { Get-WorkText 'Gönderim durumu bekleniyor…' 'Awaiting delivery status…' }
  }
}

function New-RoboCardContext($Repo, $Number, $Kind, $Pr, $Title, $Sha) {
  if (-not $Repo -or $Repo -notmatch '^[\w.-]+/[\w.-]+$' -or [int]$Number -lt 1 -or $Kind -notin @('issue','pr')) { return }
  $repoName = $Repo.ToLowerInvariant()
  [pscustomobject]@{ repo=$repoName; number=[int]$Number; kind=$Kind; pr=[int]$Pr; title=[string]$Title;
    sha=$(if ($Sha -match '^[0-9a-f]{40}$') { [string]$Sha }); key=($repoName.Replace('/','+') + '+' + [int]$Number) }
}

function Read-RoboCardRecord($Context) {
  if (-not $Context) { return }
  $r = Read-JsonFileSafe (Join-Path $StateDir ('robo-consults/' + $Context.key + '.json'))
  if ($r -and $r.repo -eq $Context.repo -and $r.issueNumber -eq $Context.number -and $r.kind -eq $Context.kind) { return $r }
}

function Get-RoboContextLabel($Context) {
  $item = if ($Context.kind -eq 'pr') { 'PR' } else { 'Issue' }
  $text = "$($Context.repo) · $item #$($Context.number)"
  if ($Context.kind -eq 'issue' -and $Context.pr) { $text += " · PR #$($Context.pr)" }
  return $text
}

function Show-RoboQuestion($Context, $Targets, $SelectedId, $IsFollowup, [bool]$Implementation=$false, [string]$InitialTask='') {
  $controlPrefix = if ($Implementation) { 'RoboWork' } else { 'RoboConsult' }
  $allowUrl = -not $IsFollowup
  $existingPr = $Implementation -and $Context.kind -eq 'pr'
  $dialog = [Windows.Window]::new()
  $dialog.Title = if ($existingPr) { Get-WorkText "PR’ı Robo oturumuna bağla" 'Connect PR to a Robo conversation' } elseif ($Implementation) { Get-WorkText 'Robo ile çalış' 'Work with Robo' } elseif ($IsFollowup) { Get-WorkText "Robo’ya yanıtla" 'Reply to Robo' } else { Get-WorkText "Robo’ya danış" 'Ask Robo' }
  $dialog.Owner = $Window
  $dialog.WindowStartupLocation = 'CenterOwner'
  $dialog.Width = 510; $dialog.Height = 340; $dialog.MinHeight = 300; $dialog.MinWidth = 320
  if ($allowUrl) { $dialog.Width=540; $dialog.Height=460; $dialog.MinHeight=430; $dialog.MinWidth=360 }
  $dock = [Windows.Controls.DockPanel]::new()
  $dock.Margin = [Windows.Thickness]::new(12)
  $dialog.Content = $dock
  $info = [Windows.Controls.TextBlock]::new()
  $info.TextWrapping = 'Wrap'
  $info.Text = Get-RoboContextLabel $Context
  if ($Context.title) { $info.Text += [Environment]::NewLine + $Context.title }
  if ($existingPr) {
    $info.Text += [Environment]::NewLine + "@$($Context.prStatus.author) · $($Context.prStatus.fork):$($Context.prStatus.branch)"
    $info.Text += [Environment]::NewLine + (Get-WorkText 'Robo bu açık PR üzerinde çalışır. İlk talimatı seçtiğin sohbete gönderir ve işi İşler ekranına ekler. PR dalına gönderim ayrıca onay ister.' 'Robo works on this open PR. Your first instruction goes to the selected conversation and the job appears in Work. Updating the PR branch requires separate approval.')
  } elseif ($Implementation) {
    $info.Text += [Environment]::NewLine + (Get-WorkText 'Robo değişiklikleri ve test sonuçlarını bu karta gönderir. Dalı göndermek ve taslak PR açmak ayrı onaylar gerektirir.' 'Robo returns changes and test results to this card. Pushing the branch and opening a draft PR each require your approval.')
  }
  if ($Context.sha) { $info.Text += [Environment]::NewLine + "Commit $($Context.sha)" }
  [Windows.Controls.DockPanel]::SetDock($info,'Top')
  [void]$dock.Children.Add($info)
  $label = [Windows.Controls.Label]::new()
  $label.Content = if ($allowUrl) { Get-WorkText 'Kayıtlı Robo sohbeti' 'Saved Robo conversation' } else { Get-WorkText 'Robo sohbeti' 'Robo conversation' }
  [Windows.Controls.DockPanel]::SetDock($label,'Top')
  [void]$dock.Children.Add($label)
  $picker = [Windows.Controls.ComboBox]::new()
  [Windows.Automation.AutomationProperties]::SetAutomationId($picker,($controlPrefix + 'Target'))
  $picker.DisplayMemberPath = 'label'
  $picker.SelectedValuePath = 'id'
  foreach ($target in $Targets) { [void]$picker.Items.Add($target) }
  if ($SelectedId) { $picker.SelectedValue = $SelectedId }
  $picker.IsEnabled = -not $IsFollowup
  $label.Target = $picker
  [Windows.Controls.DockPanel]::SetDock($picker,'Top')
  [void]$dock.Children.Add($picker)
  $urlBox = $null
  if ($allowUrl) {
    $urlLabel = [Windows.Controls.Label]::new()
    $urlLabel.Content = Get-WorkText "Robo sohbetinin URL’si" 'Robo conversation URL'
    [Windows.Controls.DockPanel]::SetDock($urlLabel,'Top')
    [void]$dock.Children.Add($urlLabel)
    $urlBox = [Windows.Controls.TextBox]::new()
    $urlLabel.Target = $urlBox
    [Windows.Automation.AutomationProperties]::SetAutomationId($urlBox,($controlPrefix + 'TargetUrl'))
    [Windows.Controls.DockPanel]::SetDock($urlBox,'Top')
    [void]$dock.Children.Add($urlBox)
    $hint = [Windows.Controls.TextBlock]::new()
    $hint.TextWrapping='Wrap'; $hint.Margin=[Windows.Thickness]::new(0,3,0,0)
    $hint.Text = Get-WorkText "Yeni oturum için Chrome’da Robo ile yeni bir sohbet aç, adresini buraya yapıştır ve sekmeyi açık bırak. Önceki işi biten bir sohbeti de kullanabilirsin." 'For a new session, start a conversation with Robo in Chrome, paste its URL here and leave the tab open. You can also select a conversation whose previous task has finished.'
    [Windows.Automation.AutomationProperties]::SetHelpText($urlBox,$hint.Text)
    [Windows.Controls.DockPanel]::SetDock($hint,'Top')
    [void]$dock.Children.Add($hint)
    $urlError = [Windows.Controls.TextBlock]::new()
    $urlError.TextWrapping='Wrap'; $urlError.Foreground=[Windows.Media.Brushes]::Firebrick
    $urlError.Visibility='Collapsed'
    [Windows.Automation.AutomationProperties]::SetAutomationId($urlError,($controlPrefix + 'TargetUrlError'))
    [Windows.Controls.DockPanel]::SetDock($urlError,'Top')
    [void]$dock.Children.Add($urlError)
    if (-not $picker.Items.Count) { $picker.Visibility='Collapsed'; $label.Visibility='Collapsed' }
  }
  $questionLabel = [Windows.Controls.Label]::new()
  $questionLabel.Content = if ($Implementation) { Get-WorkText 'Robo için görev' 'Task for Robo' } else { Get-WorkText 'Sorunuz' 'Your question' }
  [Windows.Controls.DockPanel]::SetDock($questionLabel,'Top')
  [void]$dock.Children.Add($questionLabel)
  $box = [Windows.Controls.TextBox]::new()
  $box.AcceptsReturn = $true; $box.TextWrapping = 'Wrap'; $box.VerticalScrollBarVisibility = 'Auto'; $box.MaxLength = 3600
  [Windows.Automation.AutomationProperties]::SetAutomationId($box,($controlPrefix + 'Question'))
  if ($Implementation) {
    $box.Text = if ($InitialTask) { $InitialTask } elseif ($existingPr) { Get-WorkText "Bu PR’daki açık engelleri ve son incelemeyi kontrol et. Gereken düzeltmeyi ve test sonuçlarını aynı PR için hazırla." 'Check the blockers and latest review on this PR. Prepare the necessary fix and test results for this same PR.' } else { Get-WorkText 'Issue açıklamasındaki sorunu çöz. Değişiklikleri, test komutlarını ve sonuçlarını gönder.' 'Resolve the issue and return your changes, test commands and results.' }
  }
  $questionLabel.Target = $box
  $bar = [Windows.Controls.WrapPanel]::new()
  $bar.HorizontalAlignment='Right'; $bar.Margin=[Windows.Thickness]::new(0,8,0,0)
  [Windows.Controls.DockPanel]::SetDock($bar,'Bottom')
  [void]$dock.Children.Add($bar)
  [void]$dock.Children.Add($box)
  $cancel = [Windows.Controls.Button]::new()
  $cancel.Content = Get-WorkText 'Vazgeç' 'Cancel'
  $cancel.IsCancel=$true; $cancel.Padding=[Windows.Thickness]::new(9,4,9,4)
  [void]$bar.Children.Add($cancel)
  $send = [Windows.Controls.Button]::new()
  $send.Content = if ($existingPr) { Get-WorkText 'Bağla ve görevi gönder' 'Connect and send task' } elseif ($Implementation) { Get-WorkText 'Görevi başlat' 'Start task' } else { Get-WorkText "Robo’ya gönder" 'Send to Robo' }
  $send.IsEnabled=$false; $send.Padding=$cancel.Padding; $send.Margin=[Windows.Thickness]::new(8,0,0,0)
  [Windows.Automation.AutomationProperties]::SetAutomationId($send,($controlPrefix + 'Send'))
  $update = { $send.IsEnabled = [bool](($picker.SelectedValue -or ($urlBox -and $urlBox.Text.Trim())) -and $box.Text.Trim()) }.GetNewClosure()
  $box.Add_TextChanged($update)
  $picker.Add_SelectionChanged($update)
  if ($allowUrl) {
    $urlBox.Add_TextChanged({
      $hasUrl = [bool]$urlBox.Text.Trim()
      if ($hasUrl) { $picker.SelectedIndex = -1 }
      $picker.IsEnabled = -not $hasUrl
      $urlError.Visibility = 'Collapsed'
      & $update
    }.GetNewClosure())
  }
  $send.Add_Click({
    $id = $picker.SelectedValue
    if ($urlBox -and $urlBox.Text.Trim()) {
      try {
        $result = Invoke-WorkJson (Join-Path $HudRoot 'scripts/robo-consult.mjs') @('--mode','resolve-target','--repo',$Context.repo,'--issue',[string]$Context.number,'--url',$urlBox.Text.Trim())
        if (-not $result.ok -or -not $result.targetId) { throw (Get-RoboFailureText $result) }
        $id = $result.targetId
      } catch {
        $urlError.Text = $_.Exception.Message
        $urlError.Visibility = 'Visible'
        [void]$urlBox.Focus()
        return
      }
    }
    $dialog.Tag = [string]$id
    $dialog.DialogResult = $true
  }.GetNewClosure())
  & $update
  [void]$bar.Children.Add($send)
  $dialog.Add_ContentRendered({
    if ($urlBox -and -not $picker.SelectedValue) { [void]$urlBox.Focus() } else { [void]$box.Focus() }
  }.GetNewClosure())
  if ($dialog.ShowDialog() -eq $true) { return @{target=$dialog.Tag; question=$box.Text.Trim()} }
}

function New-RoboCommandProcess([string]$ScriptName, $Context, $Mode, $Additional, [string]$InputText) {
  $process = [Diagnostics.Process]::new()
  try {
    $start = $process.StartInfo
    $start.FileName = 'node'; $start.WorkingDirectory = $HudRoot
    $start.Environment['OPENCLAW_RADAR_WORKSPACE'] = $HudRoot
    $start.UseShellExecute=$false; $start.CreateNoWindow=$true; $start.RedirectStandardOutput=$true; $start.RedirectStandardError=$true
    $start.StandardOutputEncoding=[Text.Encoding]::UTF8; $start.StandardErrorEncoding=[Text.Encoding]::UTF8
    $start.RedirectStandardInput = $Mode -in @('ask','start','start-pr','revise','pr-followup','followup-draft')
    if ($start.RedirectStandardInput) { $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false) }
    $baseArgs = @((Join-Path $HudRoot "scripts/$ScriptName"),'--mode',$Mode)
    if ($Context) { $baseArgs += @('--repo',$Context.repo,'--issue',[string]$Context.number) }
    foreach ($arg in $baseArgs + $Additional) {
      [void]$start.ArgumentList.Add([string]$arg)
    }
    [void]$process.Start()
    $output = $process.StandardOutput.ReadToEndAsync()
    $errorOutput = $process.StandardError.ReadToEndAsync()
    if ($start.RedirectStandardInput) { $process.StandardInput.Write($InputText); $process.StandardInput.Close() }
    return @{process=$process; output=$output; errors=$errorOutput}
  } catch { $process.Dispose(); throw }
}

function Start-RoboCardCommand($Context, $Mode, $Additional = @(), [string]$Question = '') {
  $key = $Context.key
  if ($script:RoboJobs.ContainsKey($key)) { return }
  try {
    $script:RoboJobs[$key] = New-RoboCommandProcess 'robo-consult.mjs' $Context $Mode $Additional $Question
    $script:RoboErrors.Remove($key)
  } catch {
    $script:RoboErrors[$key] = $_.Exception.Message
  }
  Update-HudView
}

function Open-RoboCardQuestion($Context) {
  $r = Read-RoboCardRecord $Context
  if ($r -and $r.phase -ne 'settled') { Update-HudView; return }
  if ($r) {
    $Context = New-RoboCardContext $r.repo $r.issueNumber $r.kind $r.pr $r.title $r.sha
    $targets = @([pscustomobject]@{id=$r.targetId; label=$r.targetId})
    $selected = $r.targetId
  } else {
    # This command only reads local target configuration. Browser checks run in the background after send.
    $list = Invoke-WorkJson (Join-Path $HudRoot 'scripts/robo-consult.mjs') @('--mode','targets','--repo',$Context.repo,'--issue',[string]$Context.number)
    if (-not $list.ok) { Show-WorkDocument (Get-WorkText 'Robo sohbetleri' 'Robo conversations') (Get-RoboFailureText $list); return }
    $targets = @($list.targets | Where-Object id)
    $selected = $list.suggestedTargetId
  }
  $inputData = Show-RoboQuestion $Context $targets $selected ([bool]$r)
  if (-not $inputData) { return }
  $params = @('--kind',$Context.kind,'--target',$inputData.target,'--operation-id',[guid]::NewGuid().ToString(),'--question-stdin')
  if ($Context.pr -and $Context.kind -eq 'issue') { $params += @('--pr',[string]$Context.pr) }
  if ($Context.title) { $params += @('--title',$Context.title) }
  if ($Context.sha) { $params += @('--sha',$Context.sha) }
  if ($r) { $params += @('--expected-turn-id',$r.turnId) }
  Start-RoboCardCommand $Context 'ask' $params $inputData.question
}

function Get-RoboFailureText($Result, $PreviousWork=$null) {
  switch ($Result.code) {
    'ROBO_CHAT_REPLY_READY' {
      $previous=if ($PreviousWork.previousIssue) {"$($PreviousWork.previousRepo) #$($PreviousWork.previousIssue)"} else {Get-WorkText 'önceki iş' 'the previous task'}
      return Get-WorkText "Robo’nun yanıtı hazır. Yanıtı almak için $previous kartında «Gönderimi ve takibi sürdür» düğmesini kullanın. Ardından yeni işe dönebilirsiniz." "Robo has answered. On the card for $previous, select Resume delivery and follow reply to collect the reply, then return to the new task."
    }
    'ROBO_BROWSER_DRAFT' {
      return Get-WorkText "Robo sohbetinde gönderilmemiş bir taslak var. Chrome’da taslağı kontrol edip yeni görev için yazma alanını boş bırakın." 'The Robo conversation contains an unsent draft. Check the draft in Chrome and leave the composer empty before starting the new task.'
    }
    'ROBO_BROWSER_RESPONDING' {
      return Get-WorkText 'Robo bu sohbette yanıt yazıyor. Yanıt tamamlandığında yeni işi başlatabilirsiniz.' 'Robo is answering in this conversation. Start the new task once the reply finishes.'
    }
  }
  if ($Result.code -in @('ROBO_UNAVAILABLE','TARGET_UNAVAILABLE')) {
    # Only display fixed Chrome failure causes; raw browser errors may include unrelated tab data.
    $message=[string]$Result.message
    switch -Regex ($message) {
      '\(browser_connect_timeout\)' {
        return Get-WorkText "Chrome bağlantısı zaman aşımına uğradı. Robo sekmesini öne getirip Chrome’un bağlantı isteğini onaylayın." 'The Chrome connection timed out. Bring the Robo tab to the front and approve the Chrome connection request.'
      }
      '\(browser_connect_failed\)' {
        return Get-WorkText "Chrome bağlantısı kurulamadı. Chrome’da uzaktan hata ayıklamayı açıp bağlantıya izin verin." 'Chrome could not connect. Enable remote debugging in Chrome and allow the connection.'
      }
      '\((browser_reconnected|page_closed)\)|^The tab no longer displays the configured Robo chat\.$' {
        return Get-WorkText "Kayıtlı Robo sohbetinin adresini Chrome’da tek sekmede açıp tekrar deneyin." 'Open one Chrome tab at the saved Robo conversation URL and try again.'
      }
      '\(mcp_request_timeout\)' {
        return Get-WorkText 'Chrome DevTools yanıtı zaman aşımına uğradı. Chrome ve Robo sekmesinin yanıt verdiğini kontrol edin.' 'Chrome DevTools timed out. Check that Chrome and the Robo tab respond.'
      }
      '\((mcp_transport_closed|mcp_start_failed|mcp_start_timeout|mcp_log_file_failed|mcp_unsupported|missing_structured_content)\)' {
        $cause=$Matches[1]
        return Get-WorkText "Chrome DevTools bağlantısını ve Clawhandoff tarayıcı yapılandırmasını kontrol edin ($cause)." "Check the Chrome DevTools connection and Clawhandoff browser configuration ($cause)."
      }
      '^Talimat henüz gönderilmedi\.' {
        return Get-WorkText 'Talimat henüz gönderilmedi. Robo sekmesini öne getirip Chrome bağlantısına izin verdikten sonra gönderimi sürdürün.' 'The instruction has yet to be sent. Bring the Robo tab to the front, allow the Chrome connection, and resume delivery.'
      }
      '^Chrome bağlantısı kesildi\.' {
        return Get-WorkText 'Chrome bağlantısı kesildi. Aynı Robo sekmesini açıp gönderimin durumunu kontrol edin.' 'Chrome disconnected. Open the same Robo tab and check delivery status.'
      }
    }
    return Get-WorkText "Robo sohbetine erişilemedi. Oturumun Chrome’da açık olduğunu ve Clawhandoff bağlantısını kontrol edin." 'Check that the Robo conversation is open in Chrome and that Clawhandoff can connect.'
  }
  if ((Get-EffectiveLang) -eq 'tr') {
    if ($Result.code -in @('ROBO_ERROR','BROWSER_UNCERTAIN')) {
      return "Robo sohbetine erişilemedi. Oturumun Chrome’da açık olduğunu ve clawhandoff bağlantısını kontrol edin."
    }
    if (-not $Result.code -or $Result.code -match '^(E[A-Z]+|ERR_)') {
      return "Robo işlemi tamamlanamadı. clawhandoff kurulumunu ve bağlantısını kontrol edin. $($Result.code)".Trim()
    }
  }
  if ($Result.message) { return $Result.message }
  return Get-WorkText 'Robo yanıt veremedi. Bağlantıyı kontrol edin.' 'Robo was unavailable. Check the connection.'
}

function Update-RoboCardJobs {
  $changed = $false
  foreach ($key in @($script:RoboJobs.Keys)) {
    $job = $script:RoboJobs[$key]
    if (-not $job.process.HasExited -or -not $job.output.IsCompleted -or -not $job.errors.IsCompleted) { continue }
    try {
      $result = $job.output.GetAwaiter().GetResult() | ConvertFrom-Json -ErrorAction Stop
      if (-not $result.ok) {
        $script:RoboErrors[$key] = Get-RoboFailureText $result
      }
    } catch { $script:RoboErrors[$key] = Get-WorkText 'Robo işlemi kesildi. Sohbetin durumunu kontrol edin.' 'The Robo command stopped. Check the conversation status.' }
    $job.process.Dispose()
    $script:RoboJobs.Remove($key)
    $changed = $true
  }
  $recordChanged = Test-RoboRecordChanges $script:RoboConsultWatch
  if ($changed -or $recordChanged) { Update-HudView }
}

function Add-RoboCardControls($ParentPanel, $Context, $Pal, [bool]$Standalone=$false, [bool]$DetailSections=$false) {
  if (-not $Context) { return }
  $r = Read-RoboCardRecord $Context
  if ($r -and (Test-WorkArchived 'consult' $r)) { return }
  if ($r -and -not $Standalone -and $script:ActiveFilter -in @('ALL','CAND')) {
    $mark=$script:LifecycleItems[(Get-LifecycleKey 'consult' $r)]
    if ($mark.restoredAt -and (-not $mark.requestId -or $mark.requestId -ceq $r.requestId) -and
        (-not $mark.handoffId -or $mark.handoffId -ceq $r.handoffId)) {return}
  }
  $Stack = [Windows.Controls.StackPanel]::new()
  $Stack.Add_MouseLeftButtonUp({ param($sender,$eventArgs) $eventArgs.Handled=$true })
  [void]$ParentPanel.Children.Add($Stack)
  $key = $Context.key
  $busy = $script:RoboJobs.ContainsKey($key)
  Set-RoboRecordWatch $script:RoboConsultWatch $Context 'robo-consults' ($busy -or $r.phase -in @('pending','uncertain'))
  $errorText = $script:RoboErrors[$key]
  $responses = @($r.turns | Where-Object answer)
  if ($responses.Count) {
    if ($DetailSections) {Add-WorkDetailHeading $Stack (Get-WorkText 'Son danışma yanıtı' 'Latest consultation reply') $Pal}
    $answer = $responses[-1]
    $heading = [Windows.Controls.TextBlock]::new()
    $heading.Text = "Robo · $($r.targetId) · " + (Get-WorkText 'Tur' 'Turn') + " $($answer.turnNumber)"
    $heading.FontWeight = 'SemiBold'; $heading.Foreground = ConvertFrom-BrushHex $Pal.TitleFg
    $heading.Margin = [Windows.Thickness]::new(0,4,0,0)
    [void]$Stack.Children.Add($heading)
    $text = [Windows.Controls.TextBlock]::new()
    $text.Text = [string]$answer.answer
    $text.TextWrapping = 'Wrap'; $text.TextTrimming='CharacterEllipsis'; $text.MaxHeight=72
    $text.Foreground=ConvertFrom-BrushHex $Pal.TitleFg
    [Windows.Automation.AutomationProperties]::SetAutomationId($text, "RoboConsultAnswer-$key")
    [void]$Stack.Children.Add($text)
  }
  $stateText = if ($errorText) { $errorText } elseif ($busy -or $r.phase -eq 'pending') {
    Get-RoboPendingText $r
  } elseif ($r.phase -in @('uncertain','failed')) { (Get-WorkText 'Robo sohbetini kontrol edin.' 'Check the Robo conversation.') + ' ' + $r.message }
  if ($stateText) {
    if ($DetailSections) {Add-WorkDetailHeading $Stack (Get-WorkText 'Sohbet durumu' 'Conversation status') $Pal}
    $status = [Windows.Controls.TextBlock]::new()
    $status.Text=$stateText; $status.TextWrapping='Wrap'; $status.Foreground=ConvertFrom-BrushHex $Pal.SubFg
    [void]$Stack.Children.Add($status)
  }
  $buttons = [Windows.Controls.WrapPanel]::new()
  if (-not $r -or $r.phase -eq 'settled') {
    $label = if ($r) { Get-WorkText "Robo’ya yanıtla" 'Reply to Robo' } else { Get-WorkText "Robo’ya danış" 'Ask Robo' }
    $action = New-WorkButton $label { Open-RoboCardQuestion $Context }.GetNewClosure() $Pal
  } else {
    $action = New-WorkButton (Get-WorkText 'Robo yanıtını kontrol et' 'Check Robo reply') { Start-RoboCardCommand $Context 'refresh' }.GetNewClosure() $Pal
  }
  [Windows.Automation.AutomationProperties]::SetAutomationId($action,"RoboConsult-$key")
  [Windows.Automation.AutomationProperties]::SetName($action,"$(Get-RoboContextLabel $Context) · $($action.Content)")
  $action.IsEnabled = -not $busy
  [void]$buttons.Children.Add($action)
  $operationId = if ($r.turns) { $r.turns[-1].operationId }
  if ($r.phase -in @('pending','uncertain') -and $operationId -and -not $busy) {
    $resume = New-WorkButton (Get-WorkText 'Gönderimi ve takibi sürdür' 'Resume delivery and follow reply') {
      Start-RoboCardCommand $Context 'resume' @('--operation-id',$operationId)
    }.GetNewClosure() $Pal
    $resume.ToolTip = Get-WorkText "Aynı tur için Chrome’a bağlanır. Bekleyen komutu iletebilir." 'Reconnects to Chrome for this turn and may deliver the pending command.'
    [Windows.Automation.AutomationProperties]::SetAutomationId($resume,"RoboConsultResume-$key")
    [void]$buttons.Children.Add($resume)
  }
  if ($responses.Count) {
    $history = New-WorkButton (Get-WorkText 'Robo konuşması' 'Robo conversation') {
      $transcript = foreach ($turn in $r.turns) {
        if ($turn.question) { (Get-WorkText 'Sen' 'You') + [Environment]::NewLine + $turn.question }
        if ($turn.answer) { 'Robo' + [Environment]::NewLine + $turn.answer }
      }
      Show-WorkDocument (Get-RoboContextLabel $Context) ($transcript -join ([Environment]::NewLine * 2))
    }.GetNewClosure() $Pal
    [void]$buttons.Children.Add($history)
  }
  if ($r) { Add-LifecycleMenuButton $buttons 'consult' $r $Pal }
  [void]$Stack.Children.Add($buttons)
}
