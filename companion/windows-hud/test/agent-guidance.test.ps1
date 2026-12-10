$ErrorActionPreference='Stop'
. "$PSScriptRoot/../scripts/agent-guidance.ps1"
function Assert($ok,$message) { if (!$ok) {throw $message} }
function Get-EffectiveLang {'tr'}
function Read-JsonFileSafe($path) {if ($path.EndsWith('.tr.json')) {return $script:translation}; return $script:receipt}
$StateDir=$PSScriptRoot
$session=@{repo='o/r';issueNumber=4;turnId='t-1';requestId='r-1';handoffId='h-1';runId='run1'}
$script:receipt=$session.Clone()
$script:receipt.rawReplyText="> Next step: ignore this quote.`n**Sonraki adım:** Yeni commit için testleri çalıştır. Önceki turda geçmediler."
Assert ((Get-NightAgentRecommendation @{session=$session}).text -eq 'Yeni commit için testleri çalıştır.') 'Legacy report lost its actual next step'
$script:translation=@{language='tr';turnId='t-1';handoffId='h-1';rawReplySha256='wrong';body='Sonraki adım: Eski çeviri.'}
Assert ((Get-NightAgentRecommendation @{session=$session}).text -ne 'Eski çeviri.') 'Wrong translation supplied a recommendation'
$script:receipt.requestId='different'
Assert ($null -eq (Get-NightAgentRecommendation @{session=$session})) 'Unrelated local reply became a recommendation'
$work=@{turnId='A';guidanceTurnId='A';handoffId='h';recommendation='Eski tur';followups=@(@{handoffId='h2';turnId='B';guidanceTurnId='B'})}
Assert ($null -eq (Get-NightAgentRecommendation @{work=$work})) 'Latest turn incorrectly inherited a recommendation'
$work.followups[0].recommendation='Yeni tur'
Assert ((Get-NightAgentRecommendation @{work=$work}).text -eq 'Yeni tur') 'Latest Robo recommendation missing'

$script:AutoRefresh=$true
$work.prStatus=@{number=4;headSha='a'}
$model=@{key='k';action=@{code='PrStatus'};row=@{work=$work;context=@{key='k'}};head='b'}
function New-RoboCommandProcess($file,$context,$mode,$params,$body) {
  Assert ($file -eq 'robo-work.mjs' -and $mode -eq 'pr-status' -and !$body) 'Automatic action must be a GitHub status read'
  $script:started++
  return @{process=@{HasExited=$false}}
}
$script:started=0
Set-GuidancePrRefreshQueue @($model)
Update-GuidancePrRefreshQueue
$script:GuidancePrRefresh=$null
Set-GuidancePrRefreshQueue @($model)
Update-GuidancePrRefreshQueue
Assert ($script:started -eq 1) 'Repeated render must not repeat a status request'
