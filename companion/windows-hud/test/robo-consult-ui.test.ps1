# Run with pwsh -NoProfile -STA -File robo-consult-ui.test.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$code = Join-Path $PSScriptRoot '..'
. (Join-Path $code 'scripts/companion-workflow.ps1')
. (Join-Path $code 'scripts/companion-card.ps1')
. (Join-Path $code 'scripts/robo-work.ps1')
$syntax = [Management.Automation.Language.Parser]::ParseFile((Join-Path $code 'pr-radar-hud.ps1'),[ref]$null,[ref]$null)
$prCardFn = $syntax.Find({ param($ast) $ast -is [Management.Automation.Language.FunctionDefinitionAst] -and $ast.Name -eq 'Add-PrCard' },$true)
. ([scriptblock]::Create($prCardFn.Extent.Text))
function Assert-That($Condition, $Text) { if (-not $Condition) { throw $Text } }
function Get-EffectiveLang { 'tr' }
function Get-LangTable { @{} }
function Get-PrVisualSpec { @{Badges=@(); AccentHex='#fff'} }
function ConvertFrom-BrushHex { [Windows.Media.Brushes]::White }
function Set-StyledButton {}
function New-BadgePill { [Windows.Controls.TextBlock]::new() }
function Read-JsonFileSafe($Path) {
  if (Test-Path -LiteralPath $Path) { Get-Content -Raw -Encoding utf8 -LiteralPath $Path | ConvertFrom-Json }
}
function Find-ById($Root,$Id) {
  if ([Windows.Automation.AutomationProperties]::GetAutomationId($Root) -ceq $Id) { return $Root }
  foreach ($child in [Windows.LogicalTreeHelper]::GetChildren($Root)) {
    if ($child -is [Windows.DependencyObject]) { $found = Find-ById $child $Id; if ($null -ne $found) {return $found} }
  }
}
function Update-HudView {
  $CardsStack.Children.Clear()
  Add-PrCard $item @{}
}
function Wait-ForCommand {
  $end = [datetime]::UtcNow.AddSeconds(12)
  while ($script:RoboJobs.Count -and [datetime]::UtcNow -lt $end) { Start-Sleep -Milliseconds 50; Update-RoboCardJobs }
  Assert-That (-not $script:RoboJobs.Count) 'Child command did not exit'
}

$tempRoot = [IO.DirectoryInfo]::new([IO.Path]::GetTempPath()).FullName.TrimEnd('\','/')
$HudRoot = Join-Path $tempRoot ('radar-robo-ui-' + [guid]::NewGuid().ToString('N'))
$StateDir = Join-Path $HudRoot 'state'
$dir = [IO.Directory]::CreateDirectory((Join-Path $StateDir 'robo-consults')).FullName
$scripts = [IO.Directory]::CreateDirectory((Join-Path $HudRoot 'scripts')).FullName
$previousRoot=$env:OPENCLAW_RADAR_WORKSPACE
$env:OPENCLAW_RADAR_WORKSPACE=$HudRoot
$SavePreview=$true
$item=@{repo='openclaw/openclaw';number=202096;untrustedTitle='Regression';headRefOid='a'*40;url='https://github.com/openclaw/openclaw/pull/202096'}
$recordPath = Join-Path $dir 'openclaw+openclaw+202096.json'
$buttonId = 'RoboConsult-openclaw+openclaw+202096'
$answerId = 'RoboConsultAnswer-openclaw+openclaw+202096'
$CardsStack = [Windows.Controls.StackPanel]::new()
$application=[Windows.Application]::new()
$application.ShutdownMode='OnExplicitShutdown'
$Window=[Windows.Window]::new()
$Window.ShowInTaskbar=$false; $Window.Opacity=0; $Window.ShowActivated=$false
$Window.Content=$CardsStack
[Windows.EventManager]::RegisterClassHandler([Windows.Window],[Windows.Window]::LoadedEvent,[Windows.RoutedEventHandler]{
  param($sender,$eventArgs)
  $sender.Opacity=0; $sender.ShowInTaskbar=$false
})
$Window.Show()
$timer=[Windows.Threading.DispatcherTimer]::new()
$timer.Interval=[timespan]::FromMilliseconds(40)
$timer.Add_Tick({
  $popup=@($application.Windows | Where-Object { $_.Owner -eq $Window -and $_.IsVisible }) | Select-Object -First 1
  if (-not $popup) {return}
  try {
    $pick = Find-ById $popup 'RoboConsultTarget'
    $url=Find-ById $popup 'RoboConsultTargetUrl'
    if ($script:sent -eq 0) {
      Assert-That (!$pick.Items.Count -and $url.IsVisible) 'A new PR consultation must accept a URL with an empty saved-target list'
    } else {
      Assert-That ($pick.SelectedValue -ceq 'robo-202096' -and !$url) 'A reply must stay bound to the original target'
    }
    if ($script:sent -eq 0) {$url.Text='https://team.example/chat/roboclaw/new-for-pr'}
    (Find-ById $popup 'RoboConsultQuestion').Text = $script:questions[$script:sent]
    $submit = Find-ById $popup 'RoboConsultSend'
    Assert-That $submit.IsEnabled 'Send disabled'
    $script:sent++
    $submit.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
  } catch { $script:dialogFailure=$_.Exception.Message; $popup.DialogResult=$false }
})
$script:sent=0
$script:questions = @('İlk inceleme?', 'Aynı sohbetten devam edelim mi?')
try {
  $fixture=@'
import fs from "node:fs/promises";
import path from "node:path";
const opt=k=>process.argv[process.argv.indexOf(k)+1];
const file=path.join(process.env.OPENCLAW_RADAR_WORKSPACE,"state","robo-consults","openclaw+openclaw+202096.json");
const ledger=path.join(path.dirname(file),"commands.txt");
const mode=opt("--mode");
await fs.appendFile(ledger,mode+"\n");
if(opt("--mode")==="targets"){
  console.log(JSON.stringify({ok:true,targets:[]}));
}else if(mode==="resolve-target"){
  if(opt("--url")!=="https://team.example/chat/roboclaw/new-for-pr") throw Error("Wrong URL");
  console.log(JSON.stringify({ok:true,targetId:"robo-202096"}));
}else{
  const previous=await fs.readFile(file,"utf8").then(JSON.parse).catch(()=>null);
  if(mode==="refresh"||mode==="resume"){
    if(opt("--repo")!=="openclaw/openclaw"||opt("--issue")!=="202096")throw Error("Wrong consultation card");
    if(mode==="resume"&&opt("--operation-id")!==previous.turns.at(-1).operationId)throw Error("Wrong saved operation");
    console.log(JSON.stringify({ok:true,consultation:previous}));
  }
  else {
    if(opt("--kind")!=="pr" || opt("--target")!=="robo-202096" || opt("--issue")!=="202096" ||
       (previous && opt("--expected-turn-id")!==previous.turnId)) throw Error("wrong target or turn");
    process.stdin.setEncoding("utf8"); let q=""; for await(const part of process.stdin) q+=part;
    const n=(previous?.turns.length||0)+1, t="turn-"+n;
    const record={repo:"openclaw/openclaw",issueNumber:202096,kind:"pr",title:"Regression",sha:"a".repeat(40),
      targetId:"robo-202096",phase:"settled",handoffId:"one-handoff",turnId:t,turnNumber:n,
      turns:[...(previous?.turns||[]),{operationId:opt("--operation-id"),turnId:t,turnNumber:n,question:q,answer:"Türkçe yanıt "+n}]};
    await fs.writeFile(file,JSON.stringify(record)); console.log(JSON.stringify({ok:true,consultation:record}));
  }
}
'@
  [IO.File]::WriteAllText((Join-Path $scripts 'robo-consult.mjs'),$fixture)
  $timer.Start()
  Update-HudView
  $workEntry='RoboWorkAttachPr-openclaw+openclaw+202096'
  Assert-That (!(Find-ById $CardsStack $workEntry)) 'Unknown author must not offer an owned PR attachment'
  $item.ownership='authored'
  Update-HudView
  Assert-That (Find-ById $CardsStack $workEntry) 'Missing connect action on owned Radar PR'
  for ($turn=1; $turn -le 2; $turn++) {
    $button = Find-ById $CardsStack $buttonId
    Assert-That ($null -ne $button) 'Unlinked PR card is missing Robo action'
    $label=if($turn -eq 1){"Robo’ya danış"}else{"Robo’ya yanıtla"}
    Assert-That ($button.Content -ceq $label) 'Incorrect action'
    Assert-That ([Windows.Automation.AutomationProperties]::GetName($button) -like "*#202096*$label*") 'Card accessibility name lost item identity'
    $button.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
    Assert-That (-not $script:dialogFailure) $script:dialogFailure
    Wait-ForCommand
    $record = Read-JsonFileSafe $recordPath
    Assert-That ($record.turns[-1].question -ceq $script:questions[$turn-1]) 'Question encoding or ownership mismatch'
    Assert-That ((Find-ById $CardsStack $answerId).Text -ceq "Türkçe yanıt $turn") 'Inline answer missing'
    Assert-That (Find-ById $CardsStack $workEntry) 'An existing consultation must not hide the separate work action'
    # Use a fresh set of controls for the next turn, as when reopening a card.
    Update-HudView
  }
  $pendingKey='openclaw+openclaw+202096'
  $record.phase='pending'
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $recordPath -Encoding utf8
  $ledger=Join-Path $dir 'commands.txt'
  $priorCount=@(Get-Content -LiteralPath $ledger).Count
  $SavePreview=$false
  foreach ($tick in 1..3) {
    Update-HudView
    # Advance any timer scheduled for the pending card without a wall-clock wait.
    if ($script:RoboRefreshDue -and $script:RoboRefreshDue.ContainsKey($pendingKey)) {
      $script:RoboRefreshDue[$pendingKey].when=[datetime]::UtcNow.AddSeconds(-1)
    }
    Update-RoboCardJobs
    Assert-That (-not $script:RoboJobs.Count) 'Rendering or ticking a pending consultation started a command'
  }
  Assert-That (@(Get-Content -LiteralPath $ledger).Count -eq $priorCount) 'Pending consultation started without interaction'
  (Find-ById $CardsStack $buttonId).RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
  Wait-ForCommand
  Assert-That ((@(Get-Content -LiteralPath $ledger | Select-Object -Skip $priorCount) -join ',') -ceq 'refresh') 'Status click must only refresh the consultation'
  $resume=Find-ById $CardsStack "RoboConsultResume-$pendingKey"
  Assert-That ($resume -and $resume.IsEnabled) 'Missing explicit consultation resume'
  $resume.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
  Wait-ForCommand
  Assert-That (-not $script:RoboErrors.Count) 'Consultation resume did not use the displayed operation identity'
  Assert-That ((@(Get-Content -LiteralPath $ledger | Select-Object -Skip $priorCount) -join ',') -ceq 'refresh,resume') 'Only explicit resume may resume the saved consultation operation'
  $record.phase='uncertain'
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $recordPath -Encoding utf8
  Update-HudView
  Assert-That ((Find-ById $CardsStack $buttonId).Content -eq 'Robo yanıtını kontrol et') 'Uncertain delivery offered another question'
  $record.repo='other/repo'
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $recordPath -Encoding utf8
  Update-HudView
  Assert-That (-not (Find-ById $CardsStack $answerId)) 'Wrong-repository answer leaked onto card'
  'Passed: unlinked PR card, target preview, UTF-8 question, two asynchronous replies, reopen, uncertainty and ownership.'
} finally {
  $timer.Stop(); $Window.Close(); $application.Shutdown()
  $env:OPENCLAW_RADAR_WORKSPACE=$previousRoot
  $resolved=(Resolve-Path -LiteralPath $HudRoot).Path
  if ([IO.Path]::GetDirectoryName($resolved) -ne $tempRoot -or [IO.Path]::GetFileName($resolved) -notmatch '^radar-robo-ui-[a-f0-9]{32}$') { throw 'Unexpected test path' }
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
