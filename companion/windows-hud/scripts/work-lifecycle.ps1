# Archive metadata is projected by the same CLI that validates each operation.
# Directory scans and Git inspection run outside the WPF dispatcher.
$script:LifecycleItems=@{}
$script:LifecycleJobs=@{}
$script:LifecycleListDirty=$true
$script:LifecycleListGeneration=0
$script:LifecycleNextRefresh=[datetime]::MinValue
$script:LifecycleWatchedPaths=@{}
$script:LifecycleNextFileCheck=[datetime]::MinValue
$script:LifecycleArchiveWindow=$null
$script:LifecycleListError=''

function Get-LifecycleIssue($Row) {
  if ($Row.issueNumber) {return [long]$Row.issueNumber}
  if ($Row.issue) {return [long]$Row.issue}
  return [long]$Row.number
}

function Get-LifecycleKey($Kind,$Row) {
  "$Kind/$($Row.repo)#$(Get-LifecycleIssue $Row)"
}

function Test-WorkArchived($Kind,$Row) {
  if (-not $Row) {return $false}
  $item=$script:LifecycleItems[(Get-LifecycleKey $Kind $Row)]
  if ($item) {
    # A new job may reuse the same issue after its predecessor was cleaned.
    if (($Row.requestId -and $item.requestId -and $Row.requestId -cne $item.requestId) -or
        ($Row.handoffId -and $item.handoffId -and $Row.handoffId -cne $item.handoffId)) {return $false}
    return -not $item.restoredAt
  }
  if ($Kind -eq 'local') {
    return [bool]($Row.dismissedAt -or $Row.archivedAt -or
      $Row.prState -in @('CLOSED','MERGED') -or (Get-ObservedPR $Row).state -in @('CLOSED','MERGED'))
  }
  return $false
}

function Get-LifecycleKindLabel($Kind) {
  switch ($Kind) {
    'local' {Get-WorkText 'Yerel ajan' 'Local agent'}
    'robo' {Get-WorkText 'Robo işi' 'Robo work'}
    'consult' {Get-WorkText 'Robo danışması' 'Robo consultation'}
  }
}

function Get-ArchivePhase($Phase) {
  switch ($Phase) {
    'starting' {Get-WorkText 'Başlatılıyor' 'Starting'}
    'running' {Get-WorkText 'Çalışıyor' 'Running'}
    'preparing' {Get-WorkText 'Hazırlanıyor' 'Preparing'}
    'pending' {Get-WorkText 'Yanıt bekleniyor' 'Awaiting a reply'}
    'verification_pending' {Get-WorkText 'Doğrulama bekliyor' 'Awaiting verification'}
    'uncertain' {Get-WorkText 'Tur sonucu belirsiz' 'Turn outcome uncertain'}
    'settled' {Get-WorkText 'Tur tamamlandı' 'Turn completed'}
    'review' {Get-WorkText 'İncelemeye hazır' 'Ready for review'}
    'pushed' {Get-WorkText 'Dal gönderildi' 'Branch pushed'}
    'published' {Get-WorkText 'Yayımlandı' 'Published'}
    'failed' {Get-WorkText 'Tur sona erdi' 'Turn ended'}
    'stopped' {Get-WorkText 'Yerel izleme durdu' 'Local monitoring stopped'}
    'blocked' {Get-WorkText 'İşlem bekliyor' 'Needs attention'}
    default {if ($Phase) {$Phase}}
  }
}

function Get-LifecycleTitle($Kind,$Row) {
  "$($Row.repo) #$(Get-LifecycleIssue $Row) · $(Get-LifecycleKindLabel $Kind)"
}

function Get-LifecycleSize($Value) {
  $bytes=[double]$Value
  if ($bytes -ge 1GB) {return ('{0:N2} GiB' -f ($bytes/1GB))}
  if ($bytes -ge 1MB) {return ('{0:N1} MiB' -f ($bytes/1MB))}
  if ($bytes -ge 1KB) {return ('{0:N1} KiB' -f ($bytes/1KB))}
  return ('{0:N0} B' -f $bytes)
}

function Start-LifecycleCommand($Mode,$Kind,$Row,$Extra=@()) {
  $key=if ($Mode -eq 'list') {'list'} else {Get-LifecycleKey $Kind $Row}
  if ($script:LifecycleJobs.ContainsKey($key)) {return}
  $context=$null
  $params=@()
  if ($Row) {
    $context=@{repo=$Row.repo;number=(Get-LifecycleIssue $Row)}
    if ($Kind -eq 'robo' -and $Mode -in @('archive','clean','cancel-pending') -and $script:RoboPendingConflicts) {
      $roboKey=$context.repo.ToLowerInvariant().Replace('/','+')+'+'+$context.number
      Close-RoboConflictCheck $roboKey
    }
    $params=@('--kind',$Kind)
    if ($Row.requestId) {$params+=@('--expected-request-id',$Row.requestId)}
    if ($Row.handoffId) {$params+=@('--expected-handoff-id',$Row.handoffId)}
    if ($Row.turnId) {$params+=@('--expected-turn-id',$Row.turnId)}
  }
  try {
    $job=New-RoboCommandProcess 'work-lifecycle.mjs' $context $Mode ($params+$Extra) ''
    $job.mode=$Mode; $job.row=$Row; $job.kind=$Kind; $job.generation=$script:LifecycleListGeneration
    $script:LifecycleJobs[$key]=$job
    if ($Mode -ne 'list') {Update-HudView; Update-ArchiveWindow}
  } catch {
    if ($Mode -eq 'list') {$script:LifecycleListError=$_.Exception.Message}
    else {Show-WorkDocument (Get-LifecycleTitle $Kind $Row) $_.Exception.Message}
  }
}

function Request-WorkArchive($Kind,$Row) {
  if ($Row.running -or $Row.phase -in @('starting','running','preparing','pending','uncertain','verification_pending') -or
      $Row.dispatchState -in @('prepared','dispatch_pending','dispatched','uncertain')) {
    $warn=Get-WorkText 'Bu iş arşive taşınacak. Ajan çalışmaya ve HUD güncellemeleri izlemeye devam edebilir.' 'The task will move to the archive. The agent may continue working and the HUD will keep tracking updates.'
    if ($null -eq (Show-WorkDocument (Get-LifecycleTitle $Kind $Row) $warn (Get-WorkText 'Arşivle' 'Archive'))) {return}
  }
  Start-LifecycleCommand 'archive' $Kind $Row
}

function Add-LifecycleMenuItems($Menu,$Kind,$Row) {
  $key=Get-LifecycleKey $Kind $Row
  $mi=[Windows.Controls.MenuItem]::new()
  $mi.Header=Get-WorkText 'Arşivle' 'Archive'
  $mi.IsEnabled=-not $script:LifecycleJobs.ContainsKey($key)
  $mi.Add_Click({Request-WorkArchive $Kind $Row}.GetNewClosure())
  [void]$Menu.Items.Add($mi)
  $clean=[Windows.Controls.MenuItem]::new()
  $clean.Header=Get-WorkText 'Çalışmayı temizle…' 'Clean up work…'
  $clean.IsEnabled=$mi.IsEnabled
  $clean.Add_Click({Start-LifecycleCommand 'preview' $Kind $Row}.GetNewClosure())
  [void]$Menu.Items.Add($clean)
}

function Get-LifecycleProgress($Kind,$Row) {
  $job=$script:LifecycleJobs[(Get-LifecycleKey $Kind $Row)]
  switch ($job.mode) {
    'preview' {Get-WorkText 'Temizlik önizlemesi hazırlanıyor…' 'Preparing cleanup preview…'}
    'clean' {Get-WorkText 'Çalışma temizleniyor…' 'Cleaning up work…'}
    'archive' {Get-WorkText 'Arşivleniyor…' 'Archiving…'}
    'restore' {Get-WorkText 'Geri getiriliyor…' 'Restoring…'}
    'cancel-pending' {Get-WorkText 'Talimat iptal ediliyor…' 'Cancelling instruction…'}
  }
}

function Add-LifecycleMenuButton($Bar,$Kind,$Row,$Pal) {
  $menu=[Windows.Controls.ContextMenu]::new()
  Add-LifecycleMenuItems $menu $Kind $Row
  $label=if ($Kind -eq 'consult') {Get-WorkText 'Danışma işlemleri' 'Consultation actions'} else {Get-WorkText 'İşlemler' 'Actions'}
  $progress=Get-LifecycleProgress $Kind $Row
  if ($progress) {$label=$progress}
  $btn=New-WorkButton $label {param($sender,$e) $sender.ContextMenu.PlacementTarget=$sender; $sender.ContextMenu.IsOpen=$true} $Pal
  $btn.IsEnabled=-not $progress
  $btn.ContextMenu=$menu
  [Windows.Automation.AutomationProperties]::SetAutomationId($btn,("WorkLifecycle-" + (Get-LifecycleKey $Kind $Row)))
  [void]$Bar.Children.Add($btn)
}

function Show-LifecyclePreview($Row,$Kind,$Preview) {
  $title=Get-LifecycleTitle $Kind $Row
  $lines=@($title)
  if ($Row.turnId) {$lines+=(Get-WorkText 'Tur' 'Turn')+" · $($Row.turnId)"}
  $lines+=(Get-WorkText 'Silinecek yerel veri' 'Local data to delete')+" · $(Get-LifecycleSize $Preview.bytes)"
  foreach ($entry in $Preview.entries) {$lines+="$(Get-LifecycleSize $entry.bytes)   $($entry.path)"}
  if ($Preview.losses) {$lines+=''; $lines+=Get-WorkText 'Kalıcı olarak kaybedilecek çalışma' 'Work that will be permanently lost'; $lines+=@($Preview.losses)}
  if ($Preview.residuals) {$lines+=''; $lines+=Get-WorkText 'Diskte kalacaklar' 'Items that will remain on disk'; $lines+=@($Preview.residuals)}
  if ($Preview.blockers) {
    $lines+=''; $lines+=Get-WorkText 'Temizlik bekliyor' 'Cleanup is blocked'; $lines+=@($Preview.blockers)
    if ($Preview.canCancelPending -and $Preview.cancelApproval) {
      $cancelLabel=Get-WorkText 'Gönderilmemiş talimatı iptal et' 'Cancel unsent instruction'
      if ($null -ne (Show-WorkDocument $title ($lines -join [Environment]::NewLine) $cancelLabel)) {
        Start-LifecycleCommand 'cancel-pending' $Kind $Row @('--approval',$Preview.cancelApproval)
      }
    } else {Show-WorkDocument $title ($lines -join [Environment]::NewLine)}
    return
  }
  if (-not $Preview.approval) {Show-WorkDocument $title ($lines -join [Environment]::NewLine); return}
  $confirm=Get-WorkText 'Önizlemedeki dosyaları kalıcı sil' 'Permanently delete the previewed files'
  if ($null -eq (Show-WorkDocument $title ($lines -join [Environment]::NewLine) $confirm)) {return}
  $argsList=@('--approval',$Preview.approval)
  if ($Preview.needsLossConfirmation) {
    $lossNotice=@($title,(Get-WorkText 'Bu işe ait aşağıdaki yerel içerik kalıcı olarak silinecek.' 'The following local work will be permanently lost.'))+@($Preview.losses)
    if ($null -eq (Show-WorkDocument $title ($lossNotice -join [Environment]::NewLine) (Get-WorkText 'Kayıpları onayla ve sil' 'Accept the loss and delete'))) {return}
    $argsList+='--confirm-loss'
  }
  Start-LifecycleCommand 'clean' $Kind $Row $argsList
}

function Update-WorkLifecycleJobs {
  if ($script:LifecycleHandling) {return}
  $script:LifecycleHandling=$true
  try {
    $changed=$false
    foreach ($key in @($script:LifecycleJobs.Keys)) {
      $job=$script:LifecycleJobs[$key]
      if (-not $job.process.HasExited -or -not $job.output.IsCompleted -or -not $job.errors.IsCompleted) {continue}
      $script:LifecycleJobs.Remove($key)
      try {$result=$job.output.GetAwaiter().GetResult() | ConvertFrom-Json -ErrorAction Stop}
      catch {$result=@{ok=$false;message=(Get-WorkText 'HUD işlem sonucunu okuyamadı.' 'The HUD could not read the command result.')}}
      finally {$job.process.Dispose()}
      if ($job.mode -eq 'list') {
        if ($job.generation -ne $script:LifecycleListGeneration) {$script:LifecycleListDirty=$true; continue}
        if (-not $result.ok) {$changed=$true; $script:LifecycleListError=$result.message; continue}
        $snapshot=ConvertTo-Json -Depth 8 -Compress -InputObject @($result.items | Where-Object {$_})
        if ($script:LifecycleSnapshot -cne $snapshot -or $script:LifecycleListError) {
          $next=@{}
          foreach ($item in $result.items) {if ($item) {$next[(Get-LifecycleKey $item.kind $item)]=$item}}
          $script:LifecycleItems=$next; $script:LifecycleSnapshot=$snapshot; $script:LifecycleListError=''
          $script:LifecycleWatchedPaths=@{}
          foreach ($tracked in $next.Values) {
            if ($tracked.restoredAt -or (-not $tracked.running -and -not $tracked.attention)) {continue}
            $num=Get-LifecycleIssue $tracked
            $name=$tracked.repo.Replace('/','+')+'+'+$num+'.json'
            $subPath=switch ($tracked.kind) {
              'local' {"handoffs/session-issue-$num.json"}
              'robo' {"robo-work/$name"}
              'consult' {"robo-consults/$name"}
            }
            if ($subPath) {
              $file=Join-Path $StateDir $subPath
              $script:LifecycleWatchedPaths[$file]=[IO.File]::GetLastWriteTimeUtc($file)
            }
          }
          $script:ActiveSessions=@(Read-SessionProjection)
          $changed=$true
        }
        continue
      }
      $changed=$true
      if ($job.mode -ne 'preview') {$script:LifecycleListDirty=$true; $script:LifecycleListGeneration++}
      if (-not $result.ok) {
        Show-WorkResult $result (Get-LifecycleTitle $job.kind $job.row)
        continue
      }
      switch ($job.mode) {
        'preview' {Show-LifecyclePreview $job.row $job.kind $result.preview}
        'clean' {
          $lines=@((Get-LifecycleTitle $job.kind $job.row),
            ((Get-WorkText 'Silinen öğeler' 'Items deleted')+" · $($result.receipt.count)"),
            ((Get-WorkText 'Silinen veri' 'Data deleted')+" · $(Get-LifecycleSize $result.receipt.bytes)"))
          if ($result.remaining) {$lines+=Get-WorkText 'Diskte kalanlar' 'Items left on disk'; $lines+=@($result.remaining)}
          Show-WorkDocument (Get-WorkText 'Temizlik tamamlandı' 'Cleanup completed') ($lines -join [Environment]::NewLine)
        }
        'cancel-pending' {Start-LifecycleCommand 'preview' $job.kind $job.row}
      }
    }
    $now=[datetime]::UtcNow
    if ($now -ge $script:LifecycleNextFileCheck) {
      $script:LifecycleNextFileCheck=$now.AddSeconds(2)
      foreach ($file in @($script:LifecycleWatchedPaths.Keys)) {
        $mtime=[IO.File]::GetLastWriteTimeUtc($file)
        if ($mtime -ne $script:LifecycleWatchedPaths[$file]) {
          $script:LifecycleWatchedPaths[$file]=$mtime
          $script:LifecycleListDirty=$true
        }
      }
    }
    if (-not $script:LifecycleJobs.ContainsKey('list') -and
      ($script:LifecycleListDirty -or ($script:LifecycleArchiveWindow -and $now -ge $script:LifecycleNextRefresh))) {
      $script:LifecycleListDirty=$false; $script:LifecycleNextRefresh=$now.AddSeconds(12)
      Start-LifecycleCommand 'list'
    }
    if ($changed) {Update-HudView; Update-ArchiveWindow}
  } finally {$script:LifecycleHandling=$false}
}

function Get-ArchiveHeader {
  $rows=@($script:LifecycleItems.Values | Where-Object {-not $_.restoredAt})
  $label=(Get-WorkText 'Arşiv' 'Archive')+" ($($rows.Count))"
  $running=@($rows | Where-Object running).Count
  $attention=@($rows | Where-Object attention).Count
  if ($running) {$label+=" · $running "+(Get-WorkText 'çalışıyor' 'running')}
  if ($attention) {$label+=" · $attention "+(Get-WorkText 'işlem bekliyor' 'need attention')}
  return $label
}

function Add-ArchivedSessionSection($Pal) {
  $button=New-WorkButton (Get-ArchiveHeader) {Open-WorkArchive}.GetNewClosure() $Pal
  $button.HorizontalAlignment='Left'
  [Windows.Automation.AutomationProperties]::SetAutomationId($button,'OpenWorkArchive')
  [void]$CardsStack.Children.Add($button)
}

function New-ArchiveNote($Text,$Color) {
  $label=[Windows.Controls.TextBlock]::new(); $label.Text=$Text; $label.TextWrapping='Wrap'
  $label.Foreground=ConvertFrom-BrushHex $Color
  return $label
}

function Update-ArchiveWindow {
  if (-not $script:LifecycleArchiveWindow) {return}
  $pal=$Palettes[$script:CurrentTheme]
  $script:LifecycleArchiveWindow.Title=Get-ArchiveHeader
  $panel=$script:LifecycleArchiveRows
  $panel.Children.Clear()
  if ($script:LifecycleListError) {[void]$panel.Children.Add((New-ArchiveNote $script:LifecycleListError $pal.AccentFail))}
  $filter=$script:LifecycleArchiveSearch.Text.Trim()
  $rows=foreach ($item in $script:LifecycleItems.Values) {
    if ($item.restoredAt) {continue}
    $label=Get-LifecycleTitle $item.kind $item
    if ($filter -and ("$label $($item.title) $($item.phase)").IndexOf($filter,[StringComparison]::CurrentCultureIgnoreCase) -lt 0) {continue}
    @{key=(Get-LifecycleKey $item.kind $item);start=(Get-HudWorkStart $item $item.kind);item=$item;label=$label}
  }
  if (-not $rows) {
    $text=if ($null -eq $script:LifecycleSnapshot -and -not $script:LifecycleListError) {Get-WorkText 'Arşiv okunuyor…' 'Loading archive…'}
    elseif ($filter) {Get-WorkText 'Aramayla eşleşen iş bulunamadı.' 'No matching work.'}
    else {Get-WorkText 'Arşivde iş yok.' 'The archive is empty.'}
    [void]$panel.Children.Add((New-ArchiveNote $text $pal.SubFg))
  }
  foreach ($entry in Sort-HudWorkRows $rows) {
    $item=$entry.item
    $border=[Windows.Controls.Border]::new()
    $border.Background=ConvertFrom-BrushHex $pal.RowBg
    $border.BorderBrush=ConvertFrom-BrushHex $pal.RowBorder
    $border.BorderThickness=[Windows.Thickness]::new(1); $border.CornerRadius=[Windows.CornerRadius]::new(7)
    $border.Padding=[Windows.Thickness]::new(9); $border.Margin=[Windows.Thickness]::new(0,0,4,6)
    $body=[Windows.Controls.StackPanel]::new(); $border.Child=$body
    $heading=New-ArchiveNote $entry.label $pal.TitleFg; $heading.FontWeight='SemiBold'
    [void]$body.Children.Add($heading)
    if ($item.title) {[void]$body.Children.Add((New-ArchiveNote $item.title $pal.TitleFg))}
    [void]$body.Children.Add((New-ArchiveNote (Format-HudWorkStart $entry.start) $pal.SubFg))
    $reason=switch ($item.reason) {
      'hidden' {Get-WorkText 'Önceki sürümde gizlendi' 'Hidden in an earlier version'}
      'closed' {Get-WorkText 'PR kapatıldı' 'PR closed'}
      'merged' {Get-WorkText 'PR birleştirildi' 'PR merged'}
      'cleaned' {Get-WorkText 'Temizlendi' 'Cleaned up'}
      'partial' {Get-WorkText 'Temizlik yarım kaldı' 'Cleanup incomplete'}
      default {Get-WorkText 'Arşivlendi' 'Archived'}
    }
    $status=if ($item.running) {Get-WorkText 'Çalışıyor' 'Running'} elseif ($item.attention) {Get-WorkText 'İşlem bekliyor' 'Needs attention'} else {''}
    $phase=Get-ArchivePhase $item.phase
    [void]$body.Children.Add((New-ArchiveNote ((@($reason,$status,$phase) | Where-Object {$_} | Select-Object -Unique) -join ' · ') $pal.SubFg))
    $bar=[Windows.Controls.WrapPanel]::new()
    if (-not $item.cleanedAt -and $item.cleanupState -ne 'cleaned') {
      $busy=$script:LifecycleJobs.ContainsKey($entry.key)
      if (-not $item.partial -and $item.cleanupState -ne 'cleaning') {
        $restore=New-WorkButton (Get-WorkText 'Aktif listeye geri getir' 'Restore to active list') {
          Start-LifecycleCommand 'restore' $item.kind $item
        }.GetNewClosure() $pal
        $restore.IsEnabled=-not $busy
        [void]$bar.Children.Add($restore)
      }
      $label=if ($item.partial -or $item.cleanupState -eq 'cleaning') {Get-WorkText 'Kaldığı yerden sürdür…' 'Resume cleanup…'} else {Get-WorkText 'Çalışmayı temizle…' 'Clean up work…'}
      $clean=New-WorkButton $label {Start-LifecycleCommand 'preview' $item.kind $item}.GetNewClosure() $pal
      $clean.IsEnabled=-not $busy
      [void]$bar.Children.Add($clean)
      if ($busy) {[void]$bar.Children.Add((New-ArchiveNote (Get-LifecycleProgress $item.kind $item) $pal.SubFg))}
    }
    if ($item.prUrl -match ('^https://github\.com/'+[regex]::Escape($item.repo)+'/pull/[1-9]\d*$')) {
      $url=$item.prUrl
      [void]$bar.Children.Add((New-WorkButton (Get-WorkText "PR’ı aç" 'Open PR') {Start-Process $url}.GetNewClosure() $pal))
    }
    [void]$body.Children.Add($bar); [void]$panel.Children.Add($border)
  }
}

function Open-WorkArchive {
  if ($script:LifecycleArchiveWindow) { [void]$script:LifecycleArchiveWindow.Activate(); return }
  $pal=$Palettes[$script:CurrentTheme]
  $dialog=[Windows.Window]::new(); $dialog.Owner=$Window; $dialog.WindowStartupLocation='CenterOwner'
  $dialog.Width=560; $dialog.Height=490; $dialog.MinWidth=350; $dialog.MinHeight=240
  $dialog.Background=ConvertFrom-BrushHex $pal.CardBg
  $dock=[Windows.Controls.DockPanel]::new(); $dock.Margin=[Windows.Thickness]::new(12); $dialog.Content=$dock
  $top=[Windows.Controls.DockPanel]::new(); $top.Margin=[Windows.Thickness]::new(0,0,0,8)
  [Windows.Controls.DockPanel]::SetDock($top,'Top'); [void]$dock.Children.Add($top)
  $caption=New-ArchiveNote (Get-WorkText 'Arşivde ara' 'Search archive') $pal.TitleFg
  $caption.VerticalAlignment='Center'; $caption.Margin=[Windows.Thickness]::new(0,0,6,0)
  [Windows.Controls.DockPanel]::SetDock($caption,'Left'); [void]$top.Children.Add($caption)
  $refresh=New-WorkButton (Get-WorkText 'Yenile' 'Refresh') {$script:LifecycleListDirty=$true} $pal
  [Windows.Controls.DockPanel]::SetDock($refresh,'Right'); [void]$top.Children.Add($refresh)
  $search=[Windows.Controls.TextBox]::new()
  [Windows.Automation.AutomationProperties]::SetName($search,$caption.Text)
  [void]$top.Children.Add($search)
  $scroll=[Windows.Controls.ScrollViewer]::new(); $scroll.VerticalScrollBarVisibility='Auto'
  $panel=[Windows.Controls.StackPanel]::new(); $scroll.Content=$panel; [void]$dock.Children.Add($scroll)
  $script:LifecycleArchiveWindow=$dialog; $script:LifecycleArchiveRows=$panel; $script:LifecycleArchiveSearch=$search
  $search.Add_TextChanged({Update-ArchiveWindow})
  $dialog.Add_Closed({$script:LifecycleArchiveWindow=$null; $script:LifecycleArchiveRows=$null; $script:LifecycleArchiveSearch=$null})
  $script:LifecycleListDirty=$true
  Update-ArchiveWindow
  $dialog.Show(); [void]$search.Focus()
}
