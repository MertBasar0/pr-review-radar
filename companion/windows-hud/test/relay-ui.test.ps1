$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
. "$PSScriptRoot/../scripts/companion-workflow.ps1"
. "$PSScriptRoot/../scripts/robo-work.ps1"
. "$PSScriptRoot/../scripts/relay-appearance.ps1"
. "$PSScriptRoot/../scripts/night-panel.ps1"

function Get-EffectiveLang {'tr'}
function ConvertFrom-BrushHex([string]$Hex) {
  [System.Windows.Media.SolidColorBrush]::new([System.Windows.Media.ColorConverter]::ConvertFromString($Hex))
}
function Set-StyledButton($Btn,$Bg,$Border,$Fg) {
  $Btn.Background = ConvertFrom-BrushHex $Bg
  $Btn.BorderBrush = ConvertFrom-BrushHex $Border
  $Btn.Foreground = ConvertFrom-BrushHex $Fg
}
function New-NightDetail($m,$Pal) {
  $tb = [Windows.Controls.TextBlock]::new()
  $tb.Text = 'Detail-' + $m.key
  return $tb
}
function Set-NightSelected($Key,$Toggle=$true) {
  $script:NightSelected = $Key
}
function Assert-Equal($Actual,$Expected,$Label='') {
  if ($Actual -ne $Expected) {
    $prefix = if ($Label) { "$Label : " } else { '' }
    throw "${prefix}Expected [$Expected], got [$Actual]"
  }
}

# 1. Appearance palettes: dark/light x standard/red-green/blue-yellow/mono
$requiredKeys = @(
  'CardBg','CardBorder','HeaderBg','FooterBg','TitleFg','SubFg','RowBg','RowBorder',
  'ActionBtnBg','ActionBtnBorder','ActionBtnFg','PrimaryBtnBg','PrimaryBtnBorder','PrimaryBtnFg',
  'Focus','Selected','AccentFail','AccentDirty','AccentReady','AccentGate','AccentWatch',
  'TileAllFg','TileP1Fg','TileP2Fg','TileP34Fg','TileCandFg'
)
foreach ($theme in 'dark','light') {
  foreach ($mode in 'standard','red-green','blue-yellow','mono') {
    $pal = Get-RelayPalette $theme $mode
    Assert-Equal $pal.Name $theme "palette.Name ($theme/$mode)"
    foreach ($k in $requiredKeys) {
      if ([string]::IsNullOrWhiteSpace($pal[$k])) { throw "Missing key $k for $theme/$mode" }
      [void][System.Windows.Media.ColorConverter]::ConvertFromString($pal[$k])
    }
  }
}
$monoDark = Get-RelayPalette 'dark' 'mono'
Assert-Equal $monoDark.CardBg '#000000' 'mono dark bg'
Assert-Equal $monoDark.TitleFg '#FFFFFF' 'mono dark fg'

# 2. Relay lane / signal / target projections
$pal = Get-RelayPalette 'dark' 'standard'
$mMine1 = @{
  key='mine-1'; identity='openclaw/openclaw · #101'; title='Fix gateway startup race'
  mine=$true; owner='Sende'; event='Lint düzeltmesi bekleniyor'; parallel='CI başarısız'
  recommendationSource='Yerel ajan raporu'; recommendation='Oxlint uyarısını kapat.'
  local=$false; row=@{start=[datetimeoffset]::UtcNow; context=@{key='k1'}}; pr=@{ciState='failed'}
  action=@{code='lintCorrection'; label="Lint düzeltmesini Robo’ya gönder"; effect='önizleme'}
}
$mMine2 = @{
  key='mine-2'; identity='openclaw/openclaw · #102'; title='Update existing PR branch'
  mine=$true; owner='Sende'; event='Dal farkı hazır'; parallel=''
  recommendationSource='HUD önerisi'; recommendation='PR dalını güncelle.'
  local=$true; row=@{start=[datetimeoffset]::UtcNow; context=@{key='k2'}}; pr=@{ciState='passed'}
  action=@{code='update'; label='Dal farkını incele…'; effect='onay sorar'}
}
$mVerify = @{
  key='verify-1'; identity='openclaw/openclaw · #103'; title='Verify published patch'
  mine=$true; owner='Sende'; event='Yama farkı okunacak'; parallel=''
  recommendationSource='HUD önerisi'; recommendation='GitHub farkını karşılaştır.'
  local=$false; row=@{start=[datetimeoffset]::UtcNow; context=@{key='k3'}}; pr=@{ciState='passed'}
  action=@{code='inspectPatch'; label='Yama farkını incele'; effect="GitHub’dan okur"}
}
$mOutside = @{
  key='out-1'; identity='openclaw/openclaw · #104'; title='Waiting on CI approval'
  mine=$false; owner="Maintainer’da"; event='CI onay bekliyor'; parallel=''
  recommendationSource='HUD önerisi'; recommendation='Onay mesajı hazırla.'
  local=$true; row=@{start=[datetimeoffset]::UtcNow; context=@{key='k4'}}; pr=@{ciState='approval_required'}
  action=@{code='approvalMessage'; label='Onay mesajı hazırla'; effect='panoya kopyalar'}
}

Assert-Equal (Get-RelayLane $mMine1) 'mine' 'lane mine'
Assert-Equal (Get-RelayLane $mVerify) 'verify' 'lane verify'
Assert-Equal (Get-RelayLane $mOutside) 'outside' 'lane outside'

Assert-Equal (Get-RelaySignal $mMine1 $pal)[0] '!' 'signal lintCorrection'
Assert-Equal (Get-RelaySignal $mMine2 $pal)[0] '≠' 'signal update'
Assert-Equal (Get-RelaySignal $mOutside $pal)[0] '◷' 'signal outside'

Assert-Equal (Get-RelayTarget $mMine1) 'Robo · aynı sohbet' 'target lintCorrection'
Assert-Equal (Get-RelayTarget $mMine2) 'GitHub' 'target update'
Assert-Equal (Get-RelayTarget $mVerify) 'GitHub' 'target inspectPatch'
Assert-Equal (Get-RelayTarget $mOutside) 'Maintainer' 'target approvalMessage'

# 3. Narrow vs wide Add-RelayBoard WPF layout + lazy evidence expander
$models = @($mMine1, $mMine2, $mVerify, $mOutside)
$Window = [pscustomobject]@{ ActualWidth = 456 }
$CardsStack = [Windows.Controls.StackPanel]::new()
$script:NightSelected = $null
$script:RelayEvidenceKey = $null
Add-RelayBoard $models $pal

Assert-Equal $script:NightSelected 'mine-1' 'default selected key'
Assert-Equal ($script:NightVisibleKeys -join ',') 'mine-1,mine-2,verify-1,out-1' 'lane-ordered keys'
$narrowExpander = @($CardsStack.Children | Where-Object { $_ -is [Windows.Controls.Expander] })
Assert-Equal $narrowExpander.Count 1 'narrow mode expander present'
Assert-Equal $narrowExpander[0].IsExpanded $false 'narrow expander collapsed by default'
Assert-Equal ($null -eq $narrowExpander[0].Content) $true 'narrow expander detail built lazily'

# Wide mode (>= 900) builds a 3-column Grid with expanded evidence pane
$Window = [pscustomobject]@{ ActualWidth = 960 }
$CardsStack = [Windows.Controls.StackPanel]::new()
Add-RelayBoard $models $pal
Assert-Equal $CardsStack.Children.Count 1 'wide mode single root Grid'
Assert-Equal ($CardsStack.Children[0] -is [Windows.Controls.Grid]) $true 'wide root is Grid'
Assert-Equal $CardsStack.Children[0].ColumnDefinitions.Count 3 'wide Grid has 3 columns'
$evidencePane = $CardsStack.Children[0].Children[2]
$wideExpander = @($evidencePane.Children | Where-Object { $_ -is [Windows.Controls.Expander] })
Assert-Equal $wideExpander.Count 1 'wide mode expander in column 2'
Assert-Equal $wideExpander[0].IsExpanded $true 'wide expander open by default'
Assert-Equal $wideExpander[0].Content.Text 'Detail-mine-1' 'wide expander detail hydrated'

Write-Output 'Relay appearance, lanes, targets, and responsive board tests passed.'
