function Get-RelayPalette($Theme,$StatusColors) {
  $dark=$Theme -eq 'dark'
  if ($dark) {
    $bg,$surface,$raised,$line,$fg,$sub,$accent,$ink,$sel,$focus='#111923','#1B2633','#233142','#3B4C60','#EEF2F7','#B6C3D1','#8FD8F0','#0B1F2E','#26384D','#FFFFFF'
    $roles=switch ($StatusColors) {
      'red-green' {'#84CEFF','#FFA150','#D8CDFF','#AAB4C0','#F2F2F2'}
      'blue-yellow' {'#85E0D0','#FF9EC4','#D6CCE0','#AAB4C0','#F2F2F2'}
      default {'#94DAB5','#FFAB8F','#C9BDFF','#C3CCD8','#FFD08A'}
    }
  } else {
    $bg,$surface,$raised,$line,$fg,$sub,$accent,$ink,$sel,$focus='#F4F6F8','#FFFFFF','#E9EDF2','#C2CAD4','#16202B','#4A5664','#0B5C7A','#FFFFFF','#DDE9F2','#16202B'
    $roles=switch ($StatusColors) {
      'red-green' {'#005A9C','#9A4500','#5B4B8C','#5A6470','#4A4A4A'}
      'blue-yellow' {'#00665C','#A3245C','#5D5466','#5A6470','#3F3F3F'}
      default {'#1D6B45','#A8361A','#5A4A9A','#4F5B69','#7D4C00'}
    }
  }
  if ($StatusColors -eq 'mono' -or [Windows.SystemParameters]::HighContrast) {
    if ([Windows.SystemParameters]::HighContrast) {
      $bg=[Windows.SystemColors]::WindowColor.ToString();$fg=[Windows.SystemColors]::WindowTextColor.ToString()
      $accent=[Windows.SystemColors]::HighlightColor.ToString();$ink=[Windows.SystemColors]::HighlightTextColor.ToString()
    } else {
      $bg=if ($dark){'#000000'}else{'#FFFFFF'};$fg=if ($dark){'#FFFFFF'}else{'#000000'}
      $accent=$fg;$ink=$bg
    }
    $surface=$raised=$sel=$bg;$line=$sub=$focus=$fg;$roles=@($fg)*5
  }
  $passed,$failed,$pending,$unknown,$diff=$roles
  $p=@{Name=$Theme;CardBg=$bg;CardBorder=$line;HeaderBg=$bg;FooterBg=$bg;InputBg=$surface;InputBorder=$line
    DrawerBg=$surface;DrawerBorder=$line;TitleFg=$fg;SubFg=$sub;MutedFg=$sub;HoverBtnBg=$raised
    PinActiveBg=$sel;PinActiveFg=$accent;SectionFg=$sub;RowBg=$surface;RowHoverBg=$sel;RowBorder=$line;RowDimBg=$bg
    PrNumBg=$raised;PrNumFg=$fg;PrNumBorder=$line;ActionBtnBg=$raised;ActionBtnBorder=$line;ActionBtnFg=$fg
    PrimaryBtnBg=$accent;PrimaryBtnBorder=$accent;PrimaryBtnFg=$ink;Focus=$focus;Selected=$sel}
  $groups=@{Fail=$failed;Sec=$failed;Dirty=$diff;Ready=$passed;Gate=$pending;Review=$pending;Watch=$unknown;Gold=$diff;New=$accent;Draft=$unknown}
  foreach ($k in $groups.Keys) {
    $p["Accent$k"]=$groups[$k];$p["Badge${k}Bg"]=$surface;$p["Badge${k}Fg"]=$groups[$k];$p["Badge${k}Border"]=$groups[$k]
  }
  $tiles=@{All=$fg;P1=$failed;P2=$passed;P34=$unknown;Cand=$diff}
  foreach ($k in $tiles.Keys) {
    $p["Tile${k}Bg"]=$surface;$p["Tile${k}Fg"]=$tiles[$k];$p["Tile${k}Border"]=$tiles[$k]
  }
  return $p
}

function Set-RelayAppearance($Field,$Value) {
  if ($Field -eq 'theme') {$script:CurrentTheme=$Value} else {$script:StatusColors=$Value}
  Save-HudPrefs
  Update-HudView
}

function Show-RelayAppearance($Anchor) {
  $menu=[Windows.Controls.ContextMenu]::new()
  foreach ($group in @(
    @{id='theme';title=(Get-WorkText 'Tema' 'Theme');current=$script:CurrentTheme;choices=@(@('dark','Koyu','Dark'),@('light','Açık','Light'))},
    @{id='colors';title=(Get-WorkText 'Durum renkleri' 'Status colors');current=$script:StatusColors;choices=@(@('standard','Standart','Standard'),@('red-green','Kırmızı–yeşil','Red–green'),@('blue-yellow','Mavi–sarı','Blue–yellow'),@('mono','Tek renk · yüksek kontrast','Monochrome · high contrast'))}
  )) {
    $heading=[Windows.Controls.MenuItem]::new();$heading.Header=$group.title;$heading.IsEnabled=$false;[void]$menu.Items.Add($heading)
    foreach ($choice in $group.choices) {
      $field=$group.id;$value=$choice[0];$item=[Windows.Controls.MenuItem]::new()
      $item.Header=Get-WorkText $choice[1] $choice[2];$item.IsCheckable=$true;$item.IsChecked=$group.current -eq $value
      $item.Add_Click({Set-RelayAppearance $field $value}.GetNewClosure());[void]$menu.Items.Add($item)
    }
  }
  $Anchor.ContextMenu=$menu;$menu.PlacementTarget=$Anchor;$menu.Placement='Bottom';$menu.IsOpen=$true
}
