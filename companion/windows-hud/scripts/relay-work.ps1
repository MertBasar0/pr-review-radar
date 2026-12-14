function Get-RelayLane($m) {
  if ($m.action.code -in @('verify','inspectPatch','localVerificationStatus','PrStatus')) {return 'verify'}
  if ($m.mine) {return 'mine'}
  return 'outside'
}

function Get-RelaySignal($m,$Pal) {
  $code=$m.action.code
  if ($code -eq 'lintCorrection') {return @('!', $Pal.AccentFail)}
  if ($code -in @('conflict','inspectPatch','update')) {return @('≠',$Pal.AccentDirty)}
  if ($code -eq 'detail' -and $m.pr.ciState -eq 'passed' -and $m.mine) {return @('✓',$Pal.AccentReady)}
  if ($code -eq 'testedUpdate') {return @('✓',$Pal.AccentReady)}
  if (!$m.mine) {return @('◷',$Pal.AccentGate)}
  if ($code -in @('verify','localVerificationRetry','PrStatus','refreshPr','localVerification')) {return @('?',$Pal.AccentWatch)}
  if ($m.pr.ciState -eq 'failed') {return @('!',$Pal.AccentFail)}
  return @('›',$Pal.PrimaryBtnBorder)
}

function Get-RelayTarget($m) {
  switch -Regex ($m.action.code) {
    '^(lintCorrection|Followup|Consult)$' {return (Get-WorkText 'Robo · aynı sohbet' 'Robo · same chat')}
    '^(localVerification|localVerificationRetry|continue|conflict|ci)$' {return (Get-WorkText 'Yerel ajan' 'Local agent')}
    '^(approvalMessage)$' {return 'Maintainer'}
    '^rereview$' {return 'ClawSweeper'}
    '^(refreshPr|PrStatus|inspectPatch|testedUpdate|OwnedUpdate|FollowupPrepare|FollowupAuthorize|update)$' {return 'GitHub'}
    default {return 'HUD'}
  }
}

function Show-RelayQueue($Anchor,$Items) {
  $menu=[Windows.Controls.ContextMenu]::new()
  foreach ($m in $Items) {
    $item=[Windows.Controls.MenuItem]::new();$key=$m.key
    $item.Header=$m.identity+' · '+$m.title;$item.ToolTip=$m.event
    $item.IsCheckable=$true;$item.IsChecked=$script:NightSelected -eq $key
    $item.Add_Click({Set-NightSelected $key $false}.GetNewClosure());[void]$menu.Items.Add($item)
  }
  $menu.PlacementTarget=$Anchor;$menu.Placement='Bottom';$menu.IsOpen=$true
}

function Add-RelayLanes($HostPanel,$Models,$Pal,$Wide) {
  foreach ($lane in @(@('mine','Sende','Yours'),@('verify','Doğrulamada','To verify'),@('outside','Dışarıda','Waiting outside'))) {
    $items=@($Models | Where-Object {(Get-RelayLane $_) -eq $lane[0]})
    $caption=Get-WorkText $lane[1] $lane[2]
    $strip=[Windows.Controls.DockPanel]::new();$strip.Margin=[Windows.Thickness]::new(0,0,0,5)
    $name=New-NightText ($caption.ToUpper((Get-Culture))+'  '+$items.Count) $Pal.SubFg 11
    $name.VerticalAlignment='Center';$name.FontWeight='SemiBold'
    if (!$Wide) {$name.Width=97} else {[Windows.Controls.DockPanel]::SetDock($name,'Top')}
    [void]$strip.Children.Add($name)
    $body=[Windows.Controls.StackPanel]::new()
    if (!$items.Count) {[void]$body.Children.Add((New-NightText '—' $Pal.SubFg 12))}
    $show=$items
    if (!$Wide -and $items.Count -gt 1) {
      $current=$items | Where-Object key -eq $script:NightSelected | Select-Object -First 1
      $show=@(if ($current){$current}else{$items[0]})
    }
    foreach ($m in $show) {
      $key=$m.key;$selected=$key -eq $script:NightSelected
      $line=[Windows.Controls.DockPanel]::new()
      if (!$Wide -and $items.Count -gt 1) {
        $other=New-WorkButton ('+'+($items.Count-1)+' ▾') {param($s,$e) Show-RelayQueue $s $items}.GetNewClosure() $Pal
        $other.ToolTip=$caption;[Windows.Automation.AutomationProperties]::SetName($other,($caption+' · '+$items.Count))
        [Windows.Controls.DockPanel]::SetDock($other,'Right');[void]$line.Children.Add($other)
      }
      $signal,$color=Get-RelaySignal $m $Pal
      $prid=($m.identity -split ' · ')[-1]
      $row=New-WorkButton '' {Set-NightSelected $key $false}.GetNewClosure() $Pal
      $row.HorizontalContentAlignment='Stretch';$row.Padding=[Windows.Thickness]::new(7,4,7,4)
      $captionRow=New-NightText ($prid+'   '+$signal+' '+$m.event) $color 12 $true
      $contents=[Windows.Controls.StackPanel]::new();[void]$contents.Children.Add($captionRow)
      if ($Window.ActualWidth -gt 400 -or $Window.ActualWidth -le 0) {
        [void]$contents.Children.Add((New-NightText $m.title $Pal.TitleFg 12 $true))
      }
      $row.Content=$contents;$row.ToolTip=$m.title+' · '+$m.event
      [Windows.Automation.AutomationProperties]::SetName($row,($m.identity+' · '+$m.event))
      [Windows.Automation.AutomationProperties]::SetAutomationId($row,('RelaySelect-'+$key))
      if ($selected) {
        Set-StyledButton $row $Pal.Selected $Pal.PrimaryBtnBorder $Pal.TitleFg
        $row.BorderThickness=[Windows.Thickness]::new(4,0,0,0);$captionRow.FontWeight='SemiBold'
      }
      [void]$line.Children.Add($row);[void]$body.Children.Add($line)
    }
    [void]$strip.Children.Add($body);[void]$HostPanel.Children.Add($strip)
  }
}

function New-RelayChain($m,$Pal) {
  $narrow=$Window.ActualWidth -gt 0 -and $Window.ActualWidth -le 400
  $grid=[Windows.Controls.Primitives.UniformGrid]::new()
  if ($narrow) {$grid.Columns=1} else {$grid.Rows=1;$grid.Columns=3}
  $last=if ($m.action.code -in @('lintCorrection','testedUpdate','localVerificationStatus','localVerificationRetry')) {Get-WorkText 'Yerel doğrulama' 'Local verification'}
    elseif ($m.action.code -in @('refreshPr','rereview','approvalMessage') -or $m.owner -eq 'CI'){ 'GitHub' }
    elseif ($m.local){Get-WorkText 'Yerel kayıt' 'Local record'} else {Get-WorkText 'Robo kaydı' 'Robo record'}
  $i=0
  foreach ($cell in @(@((Get-WorkText 'SON' 'LAST'),$last),@((Get-WorkText '▸ ŞİMDİ' '▸ NOW'),$m.owner),@((Get-WorkText 'SONRA' 'NEXT'),(Get-RelayTarget $m)))) {
    $border=[Windows.Controls.Border]::new();$border.Padding=[Windows.Thickness]::new(5,3,5,3)
    $border.Margin=[Windows.Thickness]::new(0,0,3,2);$border.CornerRadius=[Windows.CornerRadius]::new(3)
    if ($i -eq 1) {$border.BorderBrush=ConvertFrom-BrushHex $Pal.PrimaryBtnBorder;$border.BorderThickness=[Windows.Thickness]::new(2);$border.Background=ConvertFrom-BrushHex $Pal.Selected}
    $part=[Windows.Controls.StackPanel]::new();$border.Child=$part
    $label=New-NightText $cell[0] $Pal.SubFg 10;$label.FontWeight='SemiBold'
    if ($narrow) {$part.Orientation='Horizontal';$label.Width=72}
    [void]$part.Children.Add($label)
    $value=New-NightText $cell[1] $Pal.TitleFg 13;$value.FontWeight='SemiBold';[void]$part.Children.Add($value)
    [void]$grid.Children.Add($border);$i++
  }
  return $grid
}

function Set-RelayEvidence($Key,$Expanded) {
  if ($Expanded) {$script:RelayEvidenceKey=$Key} elseif ($script:RelayEvidenceKey -eq $Key) {$script:RelayEvidenceKey=$null}
}

function Add-RelayBoard($Models,$Pal) {
  $ordered=@(foreach ($lane in 'mine','verify','outside') {$Models|Where-Object {(Get-RelayLane $_) -eq $lane}})
  $script:NightVisibleKeys=@($ordered|ForEach-Object key)
  $selected=$ordered | Where-Object key -eq $script:NightSelected | Select-Object -First 1
  if (!$selected -and $ordered.Count) {$selected=$ordered[0]}
  $script:NightSelected=if ($selected){$selected.key}
  $wide=$Window.ActualWidth -ge 900
  $list=$decision=$evidence=$CardsStack
  if ($wide) {
    $grid=[Windows.Controls.Grid]::new()
    foreach ($w in 29,37,34) {$col=[Windows.Controls.ColumnDefinition]::new();$col.Width=[Windows.GridLength]::new($w,'Star');[void]$grid.ColumnDefinitions.Add($col)}
    $list=[Windows.Controls.StackPanel]::new();$decision=[Windows.Controls.StackPanel]::new();$evidence=[Windows.Controls.StackPanel]::new()
    $i=0;foreach ($pane in $list,$decision,$evidence) {
      $pane.Margin=[Windows.Thickness]::new(0,0,7,0);[Windows.Controls.Grid]::SetColumn($pane,$i);$i++;[void]$grid.Children.Add($pane)
    }
    [void]$CardsStack.Children.Add($grid)
  }
  Add-RelayLanes $list $Models $Pal $wide
  if (!$selected) {[void]$decision.Children.Add((New-NightText (Get-WorkText 'Açık iş yok.' 'No open work.') $Pal.SubFg));return}
  Add-NightCard $decision $selected $Pal
  $key=$selected.key
  $exp=[Windows.Controls.Expander]::new()
  $exp.Header=Get-WorkText 'Kanıt ve iş geçmişi' 'Evidence and work history'
  $exp.Foreground=ConvertFrom-BrushHex $Pal.TitleFg;$exp.Padding=[Windows.Thickness]::new(5)
  $exp.IsExpanded=$wide -or $script:RelayEvidenceKey -eq $key
  # Build the operational detail only when visible, including after a primary action opens it.
  $exp.Add_Expanded({param($s,$e) if ($e.OriginalSource -eq $s) {Set-RelayEvidence $key $true;if (!$s.Content){$s.Content=New-NightDetail $selected $Pal}}}.GetNewClosure())
  $exp.Add_Collapsed({param($s,$e) if ($e.OriginalSource -eq $s) {Set-RelayEvidence $key $false}}.GetNewClosure())
  if ($exp.IsExpanded) {$exp.Content=New-NightDetail $selected $Pal}
  [void]$evidence.Children.Add($exp)
}
