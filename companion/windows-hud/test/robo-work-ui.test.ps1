# Run with pwsh -NoProfile -STA -File robo-work-ui.test.ps1
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase
$code=Join-Path $PSScriptRoot '..'
. (Join-Path $code 'scripts/companion-workflow.ps1')
. (Join-Path $code 'scripts/companion-card.ps1')
. (Join-Path $code 'scripts/robo-work.ps1')
$source=[Management.Automation.Language.Parser]::ParseFile((Join-Path $code 'pr-radar-hud.ps1'),[ref]$null,[ref]$null)
foreach ($name in @('Add-DirectIssueBar','Add-CandidateCard','Get-StandardHandoffAgents')) {
  $fn=$source.Find({param($ast) $ast -is [Management.Automation.Language.FunctionDefinitionAst] -and $ast.Name -eq $name},$true)
  . ([scriptblock]::Create($fn.Extent.Text))
}
function Assert-That($condition,$message) {if (-not $condition) {throw $message}}
function Get-EffectiveLang {'tr'}
function Get-LangTable {@{}}
function Add-SectionHeader {}
function ConvertFrom-BrushHex {[Windows.Media.Brushes]::White}
function Set-StyledButton {}
function New-BadgePill {[Windows.Controls.TextBlock]::new()}
function Read-JsonFileSafe($p) {if(Test-Path -LiteralPath $p){Get-Content -Raw -Encoding utf8 -LiteralPath $p | ConvertFrom-Json}}
function Find-Control($c,$id) {
  if ([Windows.Automation.AutomationProperties]::GetAutomationId($c) -ceq $id) {return $c}
  foreach ($child in [Windows.LogicalTreeHelper]::GetChildren($c)) {
    if ($child -is [Windows.DependencyObject]) {$found=Find-Control $child $id; if ($null -ne $found){return $found}}
  }
}
function Get-CardTexts($c) {
  if ($c -is [Windows.Controls.TextBlock]) {$c.Text}
  foreach ($child in [Windows.LogicalTreeHelper]::GetChildren($c)) {if($child -is [Windows.DependencyObject]) {Get-CardTexts $child}}
}
function Click-Key($root,$id) {
  $btn=Find-Control $root $id
  Assert-That ($btn -and $btn.IsEnabled) "Missing enabled button $id"
  $btn.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
}
function Update-HudView {
  $CardsStack.Children.Clear()
  Add-DirectIssueBar @{}
  Add-RoboWorkSection @{}
  Add-CandidateCard $item @{}
}
function Wait-Work([string]$ExpectedError) {
  $end=[datetime]::UtcNow.AddSeconds(15)
  while ($script:RoboWorkJobs.Count -and [datetime]::UtcNow -lt $end) {Start-Sleep -Milliseconds 30; Update-RoboWorkJobs}
  Assert-That (-not $script:RoboWorkJobs.Count) 'Work process did not finish'
  $actualError=$script:RoboWorkErrors.Values.message -join '; '
  if ($ExpectedError) {Assert-That ($actualError -ceq $ExpectedError) "Expected '$ExpectedError', got '$actualError'"}
  elseif ($script:RoboWorkErrors.Count) {throw $actualError}
}
function Show-WorkDocument($title,$body,$action,$editable) {
  $script:documents.Add(@{title=$title; body=$body; action=$action})
  if ($action -and $script:approve) {return $body}
}
function Start-Process {
  [CmdletBinding()]param([string]$FilePath)
  $script:opened.Add($FilePath)
}
$tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$HudRoot=Join-Path $tempRoot ('radar-robo-work-ui-' + [guid]::NewGuid().ToString('N'))
$previousRoot=$env:OPENCLAW_RADAR_WORKSPACE
$env:OPENCLAW_RADAR_WORKSPACE=$HudRoot
$StateDir=Join-Path $HudRoot 'state'
$scripts=[IO.Directory]::CreateDirectory((Join-Path $HudRoot 'scripts')).FullName
$dir=[IO.Directory]::CreateDirectory((Join-Path $StateDir 'robo-work')).FullName
$file=Join-Path $dir 'sample+repo+14.json'
$script:ConfigObj=@{watch=@{repo='sample/repo'}}
$item=@{repo='sample/repo';number=14;untrustedTitle='Example issue'}
$CardsStack=[Windows.Controls.StackPanel]::new()
$application=[Windows.Application]::new()
$application.ShutdownMode='OnExplicitShutdown'
$Window=[Windows.Window]::new()
$Window.ShowInTaskbar=$false; $Window.Opacity=0; $Window.ShowActivated=$false; $Window.Content=$CardsStack
$Window.Show()
$script:documents=[Collections.Generic.List[object]]::new()
$script:opened=[Collections.Generic.List[string]]::new()
$script:approve=$false
$SavePreview=$true
$timer=[Windows.Threading.DispatcherTimer]::new(); $timer.Interval=[timespan]::FromMilliseconds(60)
$timer.Add_Tick({
  $popup=@($application.Windows | Where-Object {$_.Owner -eq $Window -and $_.IsVisible})| Select-Object -First 1
  if (-not $popup) {return}
  $popup.Opacity=0
  try {
    $picker=Find-Control $popup 'RoboWorkTarget'
    $urlBox=Find-Control $popup 'RoboWorkTargetUrl'
    $urlError=Find-Control $popup 'RoboWorkTargetUrlError'
    $question=Find-Control $popup 'RoboWorkQuestion'
    $send=Find-Control $popup 'RoboWorkSend'
    Assert-That ($popup.Title -eq 'Robo ile çalış' -and $urlBox.IsVisible) 'Missing URL input on work dialog'
    $preview=(Get-CardTexts $popup) -join ' '
    Assert-That ($preview -match 'ayrı onaylar' -and $preview -match 'Önceki işi biten bir sohbeti de kullanabilirsin' -and $preview -match 'sekmeyi açık bırak') 'Missing instructions'
    if ($script:issue -eq 15) {
      Assert-That (-not $picker.Items.Count -and -not $send.IsEnabled) 'Empty target list should allow pasting a URL'
    } else {
      Assert-That ($picker.SelectedValue -eq "robo-$script:issue" -and $send.IsEnabled) 'Suggested target and default task should be ready'
    }
    if ($script:editingHeld) {
      Assert-That ($picker.SelectedValue -eq 'robo-18' -and $question.Text -ceq 'Düzelt ve test et.') 'Failed start lost its target or task'
      $popup.DialogResult=$false
      return
    }
    $question.Text='Düzelt ve test et.'
    if ($script:cancelStart) {
      $urlBox.Text='https://team.example/chat/roboclaw/canceled'
      $popup.DialogResult=$false
      return
    }
    if ($script:issue -eq 16) {
      $urlBox.Text='https://team.example/'
      Click-Key $popup 'RoboWorkSend'
      Assert-That ($popup.IsVisible -and $urlError.IsVisible -and $urlError.Text -eq 'Robo sohbet bağlantısını girin.') 'Invalid URL should show its error inline'
      Assert-That ($question.Text -eq 'Düzelt ve test et.' -and $urlBox.Text -eq 'https://team.example/') 'Validation lost input'
      Assert-That (-not (Test-Path (Join-Path $dir 'sample+repo+16.json'))) 'Invalid URL dispatched work'
    }
    if ($script:issue -in @(15,16)) {
      $urlBox.Text="https://team.example/chat/roboclaw/new-$script:issue"
      Assert-That (-not $picker.IsEnabled -and -not $picker.SelectedValue -and -not $urlError.IsVisible) 'URL should take precedence over a saved target'
    }
    Click-Key $popup 'RoboWorkSend'
  } catch {$script:modalError=$_.Exception.Message;$popup.DialogResult=$false}
})
try {
  $fixture=@'
import fs from "node:fs/promises";
import path from "node:path";
import { atomicRecord } from "./state-files.mjs";
const args=process.argv.slice(2), opt=name=>args[args.indexOf(name)+1];
const dir=path.join(process.env.OPENCLAW_RADAR_WORKSPACE,"state","robo-work");
const issue=Number(opt("--issue")), file=path.join(dir,"sample+repo+"+issue+".json"), ledger=path.join(dir,"events.txt");
const mode=opt("--mode"),act=opt("--action"), sha="b".repeat(40);
const write=async (s,response={ok:true,work:s})=>{
  await atomicRecord(file,s);
  console.log(JSON.stringify(response));
};
if(mode==="targets") {
 const suggestedTargetId="robo-"+issue;
 console.log(JSON.stringify({ok:true,targets:issue===15?[]:[{id:"other",label:"other"},{id:suggestedTargetId,label:suggestedTargetId}],suggestedTargetId:issue===15?null:suggestedTargetId}));
}
else if(mode==="resolve-target") {
 const url=opt("--url");
 if(!process.argv[1].endsWith("robo-consult.mjs")||opt("--repo")!=="sample/repo")throw Error("wrong resolver");
 await fs.appendFile(path.join(dir,"resolved.txt"),url+"\n");
 console.log(JSON.stringify(url==="https://team.example/chat/roboclaw/new-"+issue?{ok:true,targetId:"new-"+issue}:{ok:false,code:"INVALID_CHAT_URL",message:"Robo sohbet bağlantısını girin."}));
}
else if(issue===18 && ["inspect-target","release-target"].includes(mode)) {
 if(opt("--target")!=="robo-18"||opt("--repo")!=="sample/repo") throw Error("Wrong target inspection");
 const log=await fs.readFile(ledger,"utf8");
 await fs.appendFile(ledger,mode+"-18\n");
 const reuse={state:"blocked",canRelease:true,targetId:"robo-18",targetLabel:"Çalışma sohbetim",handoffId:"earlier-handoff",turnId:"earlier-turn",previousRepo:"example/other",previousIssue:21,previousTitle:"İlk iş",message:"Önceki iş yerelde izleniyor."};
 if(mode==="inspect-target") {
   if(!log.includes("inspect-target-18")) Object.assign(reuse,{state:"protected",canRelease:false,message:"Yayın onayı bekliyor."});
 } else {
   if(opt("--expected-handoff-id")!==reuse.handoffId||opt("--expected-turn-id")!==reuse.turnId) throw Error("Wrong handoff or turn");
   if(!log.includes("release-target-18")) {
     console.log(JSON.stringify({ok:false,code:"ROBO_CHAT_CHANGED",message:"Tur değişti."}));process.exit(1);
   }
   Object.assign(reuse,{state:"available",canRelease:false});
 }
 console.log(JSON.stringify({ok:true,reuse}));
}
else if(mode==="start") {
 const chunks=[];for await(const chunk of process.stdin) chunks.push(chunk);
 const expectedTarget=issue===14||issue===18?"robo-"+issue:"new-"+issue;
 if(opt("--repo")!=="sample/repo"||opt("--target")!==expectedTarget||Buffer.concat(chunks).toString()!=="Düzelt ve test et.")throw Error("wrong task");
 if(issue===18) {
   const log=await fs.readFile(ledger,"utf8");
   const identity=opt("--operation-id")+" "+opt("--requested-at");
   if(!log.includes("held-start "+identity+"\n")) {
     if(log.includes("held-start "))throw Error("Retry changed its operation or requested time");
     await fs.appendFile(ledger,"held-start "+identity+"\n");
     const message="Önceki iş izleniyor.";
     const reuse={state:"blocked",canRelease:true,targetId:"robo-18",targetLabel:"Çalışma sohbetim",previousRepo:"example/other",previousIssue:21,previousTitle:"İlk iş",handoffId:"earlier-handoff",turnId:"earlier-turn",message};
     console.log(JSON.stringify({ok:false,code:"ROBO_CHAT_HELD",message,reuse}));process.exit(1);
   }
   if(log.match(/release-target-18/g)?.length!==2)throw Error("Retry before release");
 }
 await fs.appendFile(ledger,"start\n");
 await write({repo:"sample/repo",issueNumber:issue,title:"Example issue",targetId:expectedTarget,targetLabel:issue===14?undefined:"Yeni sohbet "+issue,turnId:"t",handoffId:"h",phase:"review",canRevise:true,summary:"İş tamamlandı",checks:[{command:"npm test",exitCode:0},{command:"npm lint",exitCode:2},{command:"custom test"}],candidate:{sha,files:["src/a"],diff:"real candidate diff",stat:"1 file changed"}});
} else {
 const s=JSON.parse(await fs.readFile(file,"utf8"));
 if(["pr-followup","inspect-chat-blocker","verify-chat-blocker"].includes(mode)) {
   if(opt("--expected-handoff-id")!=="h" || opt("--expected-turn-id")!=="t")throw Error("wrong source");
   const blocked={targetId:s.targetId,state:"protected",handoffId:"other-h",turnId:"other-t",previousTitle:"PR #29 previous task",
     savedReply:true,canVerify:true,message:"Önceki turun yanıtı kayıtlı."};
   if(mode==="verify-chat-blocker"){
     if(opt("--blocker-handoff-id")!=="other-h" || opt("--blocker-turn-id")!=="other-t")throw Error("wrong blocker");
     delete s.chatBlocker;
     await write(s,{ok:true,blocker:{state:"available",message:"Sohbet kullanılabilir."}});
   } else {
     s.chatBlocker=blocked;
     await write(s,mode==="pr-followup"?{ok:false,code:"ROBO_CHAT_HELD",message:blocked.message,reuse:blocked}:
        {ok:true,blocker:{...blocked,reply:"Önceki turun cevabı"}});
   }
   await fs.appendFile(ledger,mode+"\n");
   process.exit(mode==="pr-followup"?1:0);
 }
 if(mode==="refresh"||mode==="resume") {
   if(issue!==17||opt("--repo")!=="sample/repo")throw Error("Wrong recovery card");
   if(mode==="resume"&&opt("--operation-id")!==s.operation.id)throw Error("Wrong recovery operation");
   await fs.appendFile(ledger,mode+"-"+issue+"\n");
   console.log(JSON.stringify({ok:true,work:s}));
   process.exit(0);
 }
 if(mode==="open-chat"||mode==="chat"||mode==="pr-status") {
   if(opt("--expected-handoff-id")!=="h"||opt("--repo")!=="sample/repo")throw Error("wrong handoff");
   await fs.appendFile(ledger,mode+"\n");
   if(mode==="open-chat") {
     if(s.focusFailed) console.log(JSON.stringify({ok:false,code:"ROBO_CHAT_OPEN_FAILED",message:"Sohbet sekmesi bulunamadı."}));
     else console.log(JSON.stringify({ok:true}));
   } else if(mode==="chat") console.log(JSON.stringify({ok:true,sessionUrl:"https://team.example/chat/roboclaw/new-14"}));
   else {
     s.prCheckedAt="2026-11-24T08:30:00Z";
     s.prStatus=s.phase==="published"?{number:29,url:"https://github.com/sample/repo/pull/29",state:"open",draft:true,author:"Robo",headSha:sha,checkedAt:s.prCheckedAt,base:"main",approvedHead:true}:null;
     await write(s);
   }
   process.exit(0);
 }
 if(opt("--expected-sha")!==sha||opt("--expected-turn-id")!=="t"||opt("--expected-handoff-id")!=="h")throw Error("wrong identity");
 await fs.appendFile(ledger,mode+"-"+act+"\n");
 if(mode==="preview")console.log(JSON.stringify({ok:true,preview:{action:act,approvalHash:"hash-"+act,sha,fork:"owner/repo",repo:"sample/repo",branch:"topic",base:"main",title:"Fix 14",body:"Approved PR body",stat:"1 file changed"}}));
 else if(mode==="publish" && opt("--approval-hash")==="hash-"+act) {
   if(!s.publicationIntent) {
     s.publicationIntent={action:act,approvalHash:"hash-"+act};
     s.publicationError={message:"Yayın bağlantısını kontrol edin."};
     s.message="İnceleme bekleniyor.";
     await write(s,{ok:false,code:"PUBLISH_FAILED",message:s.publicationError.message});
     process.exit(1);
   }
   if(s.publicationIntent.action!==act || s.publicationIntent.approvalHash!==opt("--approval-hash"))throw Error("wrong recovery request");
   delete s.publicationIntent; delete s.publicationError;
   s.publication={pushed:true,sha,fork:"owner/repo",branch:"topic"};s.phase=act==="pr"?"published":"pushed";
   if(act==="pr"){s.publication.prNumber=28;s.publication.prUrl="https://github.com/sample/repo/pull/28";}
   await write(s);
 } else throw Error("wrong operation");
}
'@
  [IO.File]::WriteAllText((Join-Path $scripts 'robo-work.mjs'),$fixture)
  [IO.File]::WriteAllText((Join-Path $scripts 'robo-consult.mjs'),$fixture)
  Copy-Item -LiteralPath (Join-Path $code 'scripts/state-files.mjs') -Destination $scripts
  $script:DetectedAgents=@{agents=@(@{transport='browser';id='bridge:robo';isRoboBrowser=$true},@{transport='browser';id='bridge:another'},@{transport='acp';id='local'})}
  Assert-That (@(Get-StandardHandoffAgents).id -join ',' -eq 'bridge:another,local') 'Wrong legacy target filtering'
  Assert-That ((Resolve-RoboWorkIssueInput 'https://github.com/test/two/issues/113' 'other/one').key -ceq 'test+two+113') 'URL did not retain repository'
  Assert-That (-not (Resolve-RoboWorkIssueInput 'https://github.com/test/two/pull/113' 'other/one')) 'PR URL accepted as issue'
  Update-HudView
  $timer.Start(); $script:cancelStart=$true; $script:issue=14
  $resolutionLog=Join-Path $dir 'resolved.txt'
  Click-Key $CardsStack 'RoboWorkStart-sample+repo+14'
  if ($script:modalError) {throw $script:modalError}
  Assert-That (-not $script:RoboWorkJobs.Count -and -not (Test-Path $file) -and -not (Test-Path $resolutionLog)) 'Cancel resolved a URL or dispatched work'
  $script:cancelStart=$false
  (Find-Control $CardsStack 'RoboWorkIssueNumber').Text='https://github.com/sample/repo/issues/14'
  Click-Key $CardsStack 'RoboWorkDirect'
  if ($script:modalError) {throw $script:modalError}
  Wait-Work
  Assert-That (-not (Test-Path $resolutionLog)) 'Existing target went through URL resolution'
  $card=Find-Control $CardsStack 'RoboWorkCard-sample+repo+14'
  Assert-That $card ("Work card absent. State present=" + (Test-Path $file) + "; dialogs: " + ($script:documents.body -join ' / ') + "; modal error: " + $script:modalError)
  $text=(Get-CardTexts $card) -join ' '
  foreach ($term in @('robo-14','İş tamamlandı','src/a','Robo tarafından hazırlanan, yerelde doğrulanan aday')) {Assert-That ($text.Contains($term)) "Missing evidence $term"}
  foreach ($term in @('Robo tarafından bildirilen testler','npm test','npm lint','custom test')) {Assert-That (!$text.Contains($term)) "Reported checks leaked into the card: $term"}
  Click-Key $card 'RoboWorkDiff-sample+repo+14'
  Assert-That ($script:documents[-1].body -eq 'real candidate diff') 'Wrong diff'
  $ledger=Join-Path $dir 'events.txt'
  Assert-That ((Get-Content $ledger) -eq 'start') 'Initial work published unexpectedly'
  Click-Key $card 'RoboWorkChat-sample+repo+14';Wait-Work
  Assert-That ((Get-Content $ledger)[-1] -eq 'open-chat' -and $script:opened.Count -eq 0) 'Chat management did not focus its pinned browser target'
  Click-Key $card 'RoboWorkPush-sample+repo+14';Wait-Work
  Assert-That ($script:documents[-1].body.Contains(('b'*40)) -and $script:documents[-1].body.Contains('owner/repo:topic')) 'Incomplete push preview'
  Assert-That ((Get-Content $ledger) -notcontains 'publish-push') 'Canceled push was published'
  $script:approve=$true
  Click-Key $CardsStack 'RoboWorkPush-sample+repo+14';Wait-Work -ExpectedError 'Yayın bağlantısını kontrol edin.'
  $script:approve=$false
  $documentCount=$script:documents.Count
  $script:RoboWorkErrors.Clear()
  Update-HudView;Update-RoboWorkJobs
  $card=Find-Control $CardsStack 'RoboWorkCard-sample+repo+14'
  $text=(Get-CardTexts $card) -join ' '
  Assert-That ($text.Contains('Push onayı alındı') -and $text.Contains('Yayın bağlantısını kontrol edin.') -and -not $text.Contains('İnceleme bekleniyor.') -and -not $text.Contains('İncelemeye hazır')) 'Restart lost the approval or the published error'
  Assert-That (-not (Find-Control $card 'RoboWorkPr-sample+repo+14') -and -not (Find-Control $card 'RoboWorkRevise-sample+repo+14')) 'Offered actions that conflict with the saved approval'
  Assert-That ((Find-Control $card 'RoboWorkPush-sample+repo+14').Content -eq 'Onaylanan push işlemini tamamla') 'Missing push recovery action'
  Assert-That (-not $script:RoboWorkJobs.Count -and @((Get-Content $ledger) -eq 'publish-push').Count -eq 1) 'Restart attempted another push without a click'
  Click-Key $card 'RoboWorkPush-sample+repo+14'
  Assert-That (((Get-CardTexts $CardsStack) -join ' ').Contains('Fork dalı kontrol ediliyor')) 'Push did not display operation progress'
  Wait-Work
  Assert-That ($script:documents.Count -eq $documentCount -and @((Get-Content $ledger) -eq 'publish-push').Count -eq 2) 'Push recovery did not use the saved approval exactly once'
  Assert-That ((Read-JsonFileSafe $file).phase -eq 'pushed' -and (Get-Content $ledger) -notcontains 'publish-pr') 'Push opened a PR'
  Update-HudView
  Assert-That (-not (Find-Control $CardsStack 'RoboWorkPush-sample+repo+14')) 'Duplicate push on reopen'
  Click-Key $CardsStack 'RoboWorkPrStatus-sample+repo+14';Wait-Work
  Assert-That (((Get-CardTexts $CardsStack) -join ' ').Contains('Bu dal için PR bulunmadı.')) 'Pushed branch with no PR had no feedback'
  $script:approve=$false
  Click-Key $CardsStack 'RoboWorkPr-sample+repo+14';Wait-Work
  Assert-That ($script:documents[-1].body.Contains('sample/repo:main') -and $script:documents[-1].body.Contains('Approved PR body') -and $script:documents[-1].action.Contains('@owner')) 'Incomplete PR preview or missing publishing identity'
  Assert-That ((Get-Content $ledger) -notcontains 'publish-pr') 'Canceled PR was created'
  $script:approve=$true
  Click-Key $CardsStack 'RoboWorkPr-sample+repo+14';Wait-Work -ExpectedError 'Yayın bağlantısını kontrol edin.'
  $script:approve=$false
  $documentCount=$script:documents.Count
  $priorError=$script:RoboWorkErrors['sample+repo+14'].message
  $script:RoboWorkErrors.Clear();Update-HudView;Update-RoboWorkJobs
  $recoveryButton=(Find-Control $CardsStack 'RoboWorkPr-sample+repo+14').Content
  $recoveryText=(Get-CardTexts $CardsStack) -join ' '
  $savedWork=Read-JsonFileSafe $file
  Assert-That ($recoveryText.Contains('PR onayı alındı') -and $recoveryButton -eq 'Onaylanan taslak PR işlemini tamamla') "Restart lost the separate draft PR recovery action. phase=$($savedWork.phase) intent=$($savedWork.publicationIntent.action) pre-restart error=$priorError button=$recoveryButton commands=$((Get-Content $ledger) -join ',') text=$recoveryText"
  Assert-That (-not $script:RoboWorkJobs.Count -and @((Get-Content $ledger) -eq 'publish-pr').Count -eq 1) 'Reopening the card attempted another draft PR'
  Click-Key $CardsStack 'RoboWorkPr-sample+repo+14';Wait-Work
  Assert-That ($script:documents.Count -eq $documentCount -and @((Get-Content $ledger) -eq 'publish-pr').Count -eq 2) 'PR recovery did not reuse the separate approval'
  Assert-That (((Get-CardTexts $CardsStack) -join ' ').Contains('PR #28')) 'Published PR missing from work card'
  Click-Key $CardsStack 'RoboWorkOpenPr-sample+repo+14'
  Assert-That ($script:opened[-1] -ceq 'https://github.com/sample/repo/pull/28') 'Legacy receipt link did not open the right PR'
  Click-Key $CardsStack 'RoboWorkPrStatus-sample+repo+14';Wait-Work
  $card=Find-Control $CardsStack 'RoboWorkCard-sample+repo+14'
  $text=(Get-CardTexts $card) -join ' '
  foreach ($term in @('Taslak PR','PR #29','@Robo','Son PR kontrolü','bbbbbbbbbbbb')) {Assert-That ($text.Contains($term)) "Missing refreshed PR status $term"}
  Click-Key $card 'RoboWorkOpenPr-sample+repo+14'
  Assert-That ($script:opened[-1] -ceq 'https://github.com/sample/repo/pull/29') 'Stale original PR opened instead of verified replacement'
  Assert-That (Find-Control $card 'RoboWorkChatUrl-sample+repo+14') 'Saved URL requires a failed connection'
  $ctx=New-RoboCardContext 'sample/repo' 14 'issue' 0 'Example issue' $null
  Start-RoboWorkCommand $ctx 'pr-followup' @('--expected-handoff-id','h','--expected-turn-id','t','--task-stdin') 'Review'
  Wait-Work -ExpectedError 'Önceki turun yanıtı kayıtlı.'
  Assert-That (((Get-CardTexts $CardsStack) -join ' ') -like '*PR #29 previous task*') 'Blocked follow-up hid the matching turn'
  Click-Key $CardsStack 'RoboWorkInspectChatBlocker-sample+repo+14'; Wait-Work
  Click-Key $CardsStack 'RoboWorkBlockerReply-sample+repo+14'
  Assert-That ($script:documents[-1].body -ceq 'Önceki turun cevabı') 'Wrong saved reply'
  $script:approve=$false
  Click-Key $CardsStack 'RoboWorkVerifyChatBlocker-sample+repo+14'
  Assert-That (!(Get-Content $ledger | Where-Object {$_ -ceq 'verify-chat-blocker'})) 'Cancellation verified a turn'
  $script:approve=$true
  Click-Key $CardsStack 'RoboWorkVerifyChatBlocker-sample+repo+14'; Wait-Work
  $script:approve=$false
  Assert-That (!(Find-Control $CardsStack 'RoboWorkVerifyChatBlocker-sample+repo+14') -and
    @((Get-Content $ledger) -eq 'pr-followup').Count -eq 1) 'Clearing the blocker sent another task or retained the stale action'
  $record=Read-JsonFileSafe $file
  $record.prStatus | Add-Member -NotePropertyName mergeable -NotePropertyValue $null
  foreach ($case in @(
    @('open',$false,'Hedef dalla çakışma var.'),
    @('open',$true,'Hedef dalla çakışma yok.'),
    @('open',$null,'Hedef dalla çakışma durumu henüz bilinmiyor.'),
    @('closed',$false,'PR kapalı'),
    @('merged',$false,'PR birleştirildi')
  )) {
    $record.prStatus.state=$case[0];$record.prStatus.mergeable=$case[1]
    $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $file
    Update-HudView
    $text=(Get-CardTexts (Find-Control $CardsStack 'RoboWorkCard-sample+repo+14')) -join ' '
    Assert-That ($text.Contains($case[2])) "Missing PR state $($case[2])"
    if ($case[0] -ne 'open') {Assert-That (-not $text.Contains('Hedef dalla çakışma')) 'Terminal PR retained an active conflict status'}
  }
  $record.prStatus.state='closed';$record.prStatus.url='https://github.com/other/repo/pull/29'
  $record | Add-Member -NotePropertyName focusFailed -NotePropertyValue $true
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $file
  Update-HudView
  Assert-That (-not (Find-Control $CardsStack 'RoboWorkOpenPr-sample+repo+14')) 'Wrong repository link offered'
  Click-Key $CardsStack 'RoboWorkChat-sample+repo+14';Wait-Work -ExpectedError 'Sohbet sekmesi bulunamadı.'
  Click-Key $CardsStack 'RoboWorkChatUrl-sample+repo+14';Wait-Work
  Assert-That ($script:documents[-1].body -ceq 'https://team.example/chat/roboclaw/new-14' -and $script:opened.Count -eq 2) 'Focus failure navigated to another or duplicate chat'
  $record.prStatus.url='https://github.com/sample/repo/pull/29';$record.prStatus.approvedHead=$false
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $file
  Update-HudView
  $text=(Get-CardTexts (Find-Control $CardsStack 'RoboWorkCard-sample+repo+14')) -join ' '
  Assert-That ($text.Contains('PR kapalı') -and $text.Contains('onaylanan commit')) 'Closed PR state or head change missing'
  $record.prStatus | Add-Member -NotePropertyName approvedTree -NotePropertyValue $true
  $record.candidate.files=@('src/a','src/b')
  $record.prStatus | Add-Member -NotePropertyName changedFiles -NotePropertyValue 28
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $file
  Update-HudView
  $text=(Get-CardTexts (Find-Control $CardsStack 'RoboWorkCard-sample+repo+14')) -join ' '
  Assert-That ($text.Contains('PR dalının dosya ağacı onaylanan commit ile birebir aynı.') -and -not $text.Contains('PR dalındaki commit')) 'Verified equal trees reported as a changed candidate'
  Assert-That ($text.Contains('GitHub PR karşılaştırmasında 28 dosya değişmiş görünüyor. Onaylanan değişiklik 2 dosyaydı.')) 'Actual GitHub PR diff size missing for identical trees'
  $record.prStatus.approvedTree=$false
  $record.prStatus.changedFiles=2
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $file
  Update-HudView
  $text=(Get-CardTexts (Find-Control $CardsStack 'RoboWorkCard-sample+repo+14')) -join ' '
  Assert-That ($text.Contains('PR dosyaları onaylanan içerikten farklı.')) 'Subsequent tree drift missing'
  Assert-That (-not $text.Contains('GitHub PR karşılaştırmasında')) 'Equal file counts reported as different'
  $record.prStatus | Add-Member -NotePropertyName approvedPatch -NotePropertyValue $true
  $record.prStatus | Add-Member -NotePropertyName patchProof -NotePropertyValue @{files=@('src/a','src/b')}
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $file
  Update-HudView
  $text=(Get-CardTexts (Find-Control $CardsStack 'RoboWorkCard-sample+repo+14')) -join ' '
  Assert-That ($text.Contains('onaylanan 2 dosyalık yamayla birebir aynı') -and $text.Contains('Depo ağacı ilk onaylanan') -and -not $text.Contains('PR dosyaları onaylanan içerikten farklı')) 'Patch approval misrepresented as a tree mismatch'
  $record.prStatus.approvedPatch=$false
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $file
  Update-HudView
  $text=(Get-CardTexts (Find-Control $CardsStack 'RoboWorkCard-sample+repo+14')) -join ' '
  Assert-That ($text.Contains('Güncel PR farkı için onaylanan yama yeniden doğrulanmalı.') -and -not $text.Contains('dosyalık yamayla birebir aynı')) 'Expired patch evidence displayed as current'
  Assert-That (@((Get-Content $ledger) -eq 'publish-pr').Count -eq 2 -and @((Get-Content $ledger) -eq 'publish-push').Count -eq 2) 'Read-only actions published'
  foreach ($number in 15,16) {
    $script:issue=$number
    (Find-Control $CardsStack 'RoboWorkIssueNumber').Text=[string]$number
    Click-Key $CardsStack 'RoboWorkDirect'
    if ($script:modalError) {throw $script:modalError}
    Wait-Work
    $loaded=Read-JsonFileSafe (Join-Path $dir "sample+repo+$number.json")
    Assert-That ($loaded.targetId -eq "new-$number") 'Wrong work target after URL entry'
    $urlCard=Find-Control $CardsStack "RoboWorkCard-sample+repo+$number"
    Assert-That (((Get-CardTexts $urlCard) -join ' ').Contains("Yeni sohbet $number")) 'Card did not display the conversation label'
  }
  $requests=(Get-Content $resolutionLog) -join ' '
  Assert-That ($requests -ceq 'https://team.example/chat/roboclaw/new-15 https://team.example/ https://team.example/chat/roboclaw/new-16') 'Unexpected resolver requests'

  $pendingKey='sample+repo+17'
  $pending=@{repo='sample/repo';issueNumber=17;targetId='robo-17';phase='pending';dispatchState='prepared';operation=@{id='7ee67d06-41e4-4858-979e-ef94012846c1';mode='start';turnNumber=1}}
  $pending | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $dir "$pendingKey.json") -Encoding utf8
  $priorEvents=@(Get-Content -LiteralPath $ledger)
  $SavePreview=$false
  foreach ($tick in 1..3) {
    Update-HudView
    # Make any timer entry created by this render due immediately.
    if ($script:RoboWorkDue -and $script:RoboWorkDue.ContainsKey($pendingKey)) {
      $script:RoboWorkDue[$pendingKey].next=[datetime]::UtcNow.AddSeconds(-1)
    }
    Update-RoboWorkJobs
    Assert-That (-not $script:RoboWorkJobs.Count) 'Rendering or ticking a pending work card started a command'
  }
  Assert-That (@(Get-Content -LiteralPath $ledger).Count -eq $priorEvents.Count) 'Pending work launched a command without interaction'
  Click-Key $CardsStack "RoboWorkRefresh-$pendingKey"; Wait-Work
  Assert-That ((@(Get-Content -LiteralPath $ledger | Select-Object -Skip $priorEvents.Count) -join ',') -ceq 'refresh-17') 'Status click must only refresh the selected work'
  Click-Key $CardsStack "RoboWorkResume-$pendingKey"; Wait-Work
  Assert-That ((@(Get-Content -LiteralPath $ledger | Select-Object -Skip $priorEvents.Count) -join ',') -ceq 'refresh-17') 'Cancel must leave the prepared turn pending'
  $script:approve=$true
  Click-Key $CardsStack "RoboWorkResume-$pendingKey"; Wait-Work
  $script:approve=$false
  Assert-That ((@(Get-Content -LiteralPath $ledger | Select-Object -Skip $priorEvents.Count) -join ',') -ceq 'refresh-17,resume-17') 'Only explicit resume may resume the saved work operation'
  Assert-That (-not (Find-Control $CardsStack "RoboWorkInspectTarget-$pendingKey")) 'Unrelated pending work offered to end another turn'
  $key='sample+repo+18'; $script:issue=18; $script:approve=$false
  (Find-Control $CardsStack 'RoboWorkIssueNumber').Text='18'
  Click-Key $CardsStack 'RoboWorkDirect'
  if ($script:modalError) {throw $script:modalError}
  Wait-Work -ExpectedError 'Önceki iş izleniyor.'
  Assert-That (Find-Control $CardsStack "RoboWorkReleaseTarget-$key") 'Freshly inspected target unnecessarily required a second inspection'
  $heldText=@(Get-CardTexts (Find-Control $CardsStack "RoboWorkCard-$key"))
  Assert-That (@($heldText -ceq 'Önceki iş izleniyor.').Count -eq 1) 'Duplicated the blocker diagnostic'
  Assert-That (($heldText -join ' ').Contains('example/other #21') -and ($heldText -join ' ').Contains('Çalışma sohbetim')) 'Initial hold did not identify the previous issue and conversation'
  Assert-That (-not (Test-RoboTargetReview @{state='blocked';canRelease=$true;targetId='other';handoffId='h';turnId='t'} 'robo-18')) 'Unexpected target accepted'
  Assert-That (-not (Test-RoboTargetReview @{state='blocked';canRelease='false';targetId='robo-18';handoffId='h';turnId='t'} 'robo-18')) 'Invalid release authority accepted'
  $script:editingHeld=$true
  Click-Key $CardsStack "RoboWorkRetry-$key"
  $script:editingHeld=$false
  if ($script:modalError) {throw $script:modalError}
  Click-Key $CardsStack "RoboWorkInspectTarget-$key"; Wait-Work
  Assert-That (-not (Find-Control $CardsStack "RoboWorkReleaseTarget-$key")) 'Protected turn offered release'
  Assert-That (((Get-CardTexts (Find-Control $CardsStack "RoboWorkCard-$key")) -join ' ').Contains('Yayın onayı bekliyor.')) 'Protected turn reason missing'
  Click-Key $CardsStack "RoboWorkInspectTarget-$key"; Wait-Work
  Click-Key $CardsStack "RoboWorkReleaseTarget-$key"
  $details=$script:documents[-1]
  foreach($term in @('example/other #21','İlk iş','robo-18','earlier-handoff','earlier-turn','sample/repo · Issue #18')) {
    Assert-That ($details.body.Contains($term)) "Wrong or missing release confirmation detail $term"
  }
  Assert-That (-not $script:RoboWorkJobs.Count -and -not ((Get-Content $ledger) -contains 'release-target-18')) 'Cancel released or dispatched'
  $script:approve=$true
  Click-Key $CardsStack "RoboWorkReleaseTarget-$key"; Wait-Work -ExpectedError 'Tur değişti.'
  Assert-That (-not (Find-Control $CardsStack "RoboWorkReleaseTarget-$key") -and -not (Find-Control $CardsStack "RoboWorkStartSaved-$key")) 'Stale release was reused'
  Click-Key $CardsStack "RoboWorkInspectTarget-$key"; Wait-Work
  Click-Key $CardsStack "RoboWorkReleaseTarget-$key"; Wait-Work
  Assert-That (-not (Test-Path -LiteralPath (Join-Path $dir "$key.json"))) 'Release silently dispatched the new task'
  Click-Key $CardsStack "RoboWorkStartSaved-$key"; Wait-Work
  Assert-That ((Read-JsonFileSafe (Join-Path $dir "$key.json")).targetId -eq 'robo-18' -and -not $script:RoboWorkDrafts[$key]) 'Explicit retry did not start the saved task'
  $diagnostic=Get-RoboFailureText @{code='TARGET_UNAVAILABLE';message='Chrome DevTools MCP could not complete list_pages (browser_connect_timeout): unrelated private tabs'}
  Assert-That ($diagnostic.Contains('zaman aşımına') -and -not $diagnostic.Contains('private')) 'Chrome diagnostic missing or exposed raw details'
  $diagnostic=Get-RoboFailureText @{code='TARGET_UNAVAILABLE';message='Unknown private data'}
  Assert-That (-not $diagnostic.Contains('private')) 'Displayed unrecognized raw browser diagnostic'
  $previousWork=@{previousRepo='example/other';previousIssue=21}
  $reply=Get-RoboFailureText @{code='ROBO_CHAT_REPLY_READY'} $previousWork
  Assert-That ($reply.Contains('example/other #21') -and $reply.Contains('Gönderimi ve takibi sürdür')) 'Completed reply did not guide user to the correct card and action'
  'Passed chat opening and fallback, verified and legacy PR links, current status and author, separate approvals, restart and read-only management.'
} finally {
  $env:OPENCLAW_RADAR_WORKSPACE=$previousRoot
  $timer.Stop();$Window.Close();$application.Shutdown()
  $resolved=[IO.Path]::GetFullPath($HudRoot)
  if ([IO.Path]::GetDirectoryName($resolved).TrimEnd('\','/') -ne $tempRoot.TrimEnd('\','/') -or [IO.Path]::GetFileName($resolved) -notmatch '^radar-robo-work-ui-[a-f0-9]{32}$') {throw "Unexpected test directory $resolved"}
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
