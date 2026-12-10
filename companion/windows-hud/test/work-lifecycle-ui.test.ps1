$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
. (Join-Path $PSScriptRoot '../scripts/companion-workflow.ps1')
. (Join-Path $PSScriptRoot '../scripts/companion-card.ps1')
. (Join-Path $PSScriptRoot '../scripts/robo-work.ps1')
function Assert-That($Value,$Message) {if (-not $Value) {throw $Message}}
function Set-StyledButton {}
function ConvertFrom-BrushHex {[Windows.Media.Brushes]::White}
function Get-EffectiveLang {'tr'}
function Read-JsonFileSafe($File) {if (Test-Path -LiteralPath $File) {Get-Content -Raw -LiteralPath $File | ConvertFrom-Json}}
function Update-HudView {}
function Add-SectionHeader {}
function Show-WorkDocument($Title,$Body,$Action) {
  $script:Documents+=@{title=$Title;body=$Body;action=$Action}
  if ($Action -and $script:Choices.Count -and $script:Choices.Dequeue()) {return $Body}
}
function Wait-Lifecycle {
  $end=[datetime]::UtcNow.AddSeconds(10)
  do {Update-WorkLifecycleJobs; Start-Sleep -Milliseconds 20} while (
    ($script:LifecycleJobs.Count -or $script:LifecycleListDirty) -and [datetime]::UtcNow -lt $end)
  Assert-That (!$script:LifecycleJobs.Count -and !$script:LifecycleListDirty) 'Lifecycle workers did not drain'
}
function Click-MenuItem($Menu,$Header) {
  $item=$Menu.Items | Where-Object Header -eq $Header
  Assert-That ($item -and $item.IsEnabled) "Missing action: $Header"
  $item.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.MenuItem]::ClickEvent))
}

$temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')
$HudRoot=Join-Path $temp ('hud-archive-ui-'+[guid]::NewGuid().ToString('N'))
$scripts=[IO.Directory]::CreateDirectory((Join-Path $HudRoot 'scripts')).FullName
$StateDir=[IO.Directory]::CreateDirectory((Join-Path $HudRoot 'state')).FullName
$ActiveSessionsPath=Join-Path $StateDir 'handoffs/active-sessions.json'
$Palettes=@{test=@{}}; $script:CurrentTheme='test'; $script:Choices=[Collections.Queue]::new()
$script:Documents=@()
$script:LifecycleArchiveWindow=[Windows.Window]::new()
$script:LifecycleArchiveRows=[Windows.Controls.StackPanel]::new()
$script:LifecycleArchiveSearch=[Windows.Controls.TextBox]::new()
$row=@{repo='example/project';issueNumber=91;requestId='q';handoffId='h';turnId='t';phase='running';title='Repair old build'}
try {
  $row | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $HudRoot 'fixture.json')
  @'
import fs from "node:fs";
const args=process.argv.slice(2), value=k=>args[args.indexOf(k)+1], mode=value("--mode");
const row=JSON.parse(fs.readFileSync("fixture.json","utf8").replace(/^\uFEFF/,""));
const file="archive.json";
let items=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):[];
fs.appendFileSync("calls",JSON.stringify(args)+"\n");
function out(fields){console.log(JSON.stringify({ok:true,...fields}));}
if(mode==="list"){if(args.includes("--issue"))throw Error("Leaked item into list");out({items});}
else {
  for(const [key,v] of [["--kind","local"],["--repo",row.repo],["--issue","91"],["--expected-request-id","q"],["--expected-handoff-id","h"],["--expected-turn-id","t"]]){
    if(!args.includes(key)||value(key)!==v)throw Error("Unpinned "+key);
  }
  if(mode==="archive"||mode==="restore"){
    const item={...row,kind:"local",reason:"manual",running:true,attention:true,
      ...(mode==="archive"?{archivedAt:"2026-01-01"}:{restoredAt:"2026-01-02"})};
    fs.writeFileSync(file,JSON.stringify([item]));out({item});
  } else if(mode==="preview"){
    const pending=fs.existsSync("pending");
    out({preview:{approval:"snapshot",bytes:2048,entries:[{path:"worktree/dirty",bytes:2048}],losses:["aabbcc unpublished"],needsLossConfirmation:true,
      blockers:pending?["prepared instruction"]:[],canCancelPending:pending,cancelApproval:"prepared-key",residuals:["shared mirror"]}});
  } else if(mode==="clean"){if(value("--approval")!=="snapshot"||!args.includes("--confirm-loss"))throw Error("Missing approval");
    out({cleaned:true,receipt:{count:1,bytes:2048},remaining:["shared mirror"]});}
  else if(mode==="cancel-pending"){if(value("--approval")!=="prepared-key")throw Error("Wrong unsent command");fs.unlinkSync("pending");out({});}
  else throw Error(mode);
}
'@ | Set-Content -LiteralPath (Join-Path $scripts 'work-lifecycle.mjs')
  $menu=Get-SessionMenu $row $null $null
  Assert-That (!($menu.Items.Header -contains 'Kartı gizle…')) 'The obsolete Hide action is still present'
  $script:Choices.Enqueue($false); Click-MenuItem $menu 'Arşivle'
  Assert-That (!$script:LifecycleJobs.Count) 'Archiving started after cancellation'
  $script:Choices.Enqueue($true); Click-MenuItem $menu 'Arşivle'; Wait-Lifecycle
  Assert-That (Test-WorkArchived 'local' $row) 'Archived work still appears in the active list'
  Assert-That (!(Test-WorkArchived 'robo' $row)) 'Archive hid another type of work'
  $new=$row.Clone(); $new.requestId='new'
  Assert-That (!(Test-WorkArchived 'local' $new)) 'Archive hid new work on the same issue'
  Assert-That ($script:LifecycleArchiveWindow.Title -like '*1 çalışıyor*1 işlem bekliyor*') 'Archive counts missing'
  $script:LifecycleArchiveSearch.Text='unmatched'; Update-ArchiveWindow
  Assert-That ($script:LifecycleArchiveRows.Children[0].Text -like '*eşleşen iş bulunamadı*') 'Archive search ignored query'
  $script:LifecycleArchiveSearch.Text='91'; Update-ArchiveWindow
  $buttons=$script:LifecycleArchiveRows.Children[0].Child.Children[-1]
  $restore=$buttons.Children | Where-Object Content -eq 'Aktif listeye geri getir'
  $restore.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent)); Wait-Lifecycle
  Assert-That (!(Test-WorkArchived 'local' $row)) 'Restore failed'
  $script:Choices.Enqueue($true); $script:Choices.Enqueue($false)
  Click-MenuItem $menu 'Çalışmayı temizle…'; Wait-Lifecycle
  $calls=Get-Content -LiteralPath (Join-Path $HudRoot 'calls')
  Assert-That (-not ($calls -match '"clean"')) 'Loss-confirmation cancellation deleted work'
  Assert-That (($script:Documents.body -join ' ') -like '*worktree/dirty*' -and ($script:Documents.body -join ' ') -like '*shared mirror*') 'Preview lacks owned paths or residuals'
  $script:Choices.Enqueue($true); $script:Choices.Enqueue($true)
  Click-MenuItem $menu 'Çalışmayı temizle…'; Wait-Lifecycle
  Assert-That ($script:Documents[-1].title -eq 'Temizlik tamamlandı' -and $script:Documents[-1].body -like '*2*KiB*') 'Clean receipt missing'
  New-Item -ItemType File -Path (Join-Path $HudRoot 'pending') | Out-Null
  $script:Choices.Enqueue($true); $script:Choices.Enqueue($false)
  Click-MenuItem $menu 'Çalışmayı temizle…'; Wait-Lifecycle
  $calls=Get-Content -LiteralPath (Join-Path $HudRoot 'calls')
  Assert-That (@($calls -match '"cancel-pending"').Count -eq 1 -and @($calls -match '"clean"').Count -eq 1) 'Pending cancellation must re-preview without deleting'
  $consultDir=[IO.Directory]::CreateDirectory((Join-Path $StateDir 'robo-consults')).FullName
  $consult=@{repo='example/project';issueNumber=43;kind='pr';phase='settled';requestId='consult-req';handoffId='consult-job';
    turns=@(@{question='Durum?';answer='Hazır.';turnNumber=1})}
  $consult | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $consultDir 'example+project+43.json')
  $script:LifecycleItems[(Get-LifecycleKey 'consult' $consult)]=@{kind='consult';repo=$consult.repo;issueNumber=43;
    restoredAt='2026-01-03';requestId=$consult.requestId;handoffId=$consult.handoffId}
  $CardsStack=[Windows.Controls.StackPanel]::new(); $script:ActiveFilter='ALL'
  Add-RoboWorkSection @{}
  Assert-That ($CardsStack.Children.Count -eq 1 -and $CardsStack.Children[0].Child.Children[0].Text -like '*#43*') 'A restored orphan consultation had no active card'
  $embedded=[Windows.Controls.StackPanel]::new()
  Add-RoboCardControls $embedded (New-RoboCardContext $consult.repo 43 'pr' 0 '' '') @{}
  Assert-That (!$embedded.Children.Count) 'Restored consultation was duplicated in the same view'
  'Passed archive and restore, scope, search, running counts, preview, loss approval, cancel-pending and receipt.'
} finally {
  $target=[IO.Path]::GetFullPath($HudRoot)
  if ([IO.Path]::GetDirectoryName($target) -ne $temp -or [IO.Path]::GetFileName($target) -notmatch '^hud-archive-ui-[a-f0-9]{32}$') {throw 'Unsafe fixture directory'}
  Remove-Item -LiteralPath $target -Recurse -Force
}
