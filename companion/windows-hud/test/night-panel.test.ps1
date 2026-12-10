$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
. "$PSScriptRoot/../scripts/companion-workflow.ps1"
. "$PSScriptRoot/../scripts/robo-work.ps1"
. "$PSScriptRoot/../scripts/night-panel.ps1"
function Get-EffectiveLang {'tr'}
function Get-NightLocalDrafts {}
function Format-RelativeAge($When) {'az önce'}
function Get-ObservedPR($Sess) {$script:observed}
function Get-NightAgentRecommendation($Row) {if ($Row.advice) {@{text=$Row.advice;headSha=$Row.adviceHead}}}
function Assert-Equal($Actual,$Expected) {
  if ($Actual -ne $Expected) { throw "Expected [$Expected], got [$Actual]" }
}
$current='a'*40
$past='b'*40
$row=@{key='local/a/b#1';session=@{repo='a/b';issueNumber=1;prNumber=2;phase='verification_pending';handoffId='h';summary='reply';headSha=$current}}
$script:observed=@{state='OPEN';number=2;verifiedAt=[datetimeoffset]::Now;headRefOid=$current;ciState='passed';reviewThreads=@(@{id='t';resolved=$false;body='Please fix';url='link'})}
$model=Get-NightWorkModel $row
Assert-Equal $model.action.code 'review'
Assert-Equal $model.mine $true
Assert-Equal ($model.parallel.Contains('önceki tur')) $true
$row.session.phase='settled'
$script:observed.reviewThreads[0].outdated=$true
Assert-Equal (Get-NightWorkModel $row).action.code 'continue'
$row.advice='Etkilenen iki testi çalıştır.'
$model=Get-NightWorkModel $row
Assert-Equal $model.recommendationSource 'Yerel ajan önerisi'
Assert-Equal $model.recommendation $row.advice
$script:observed.verifiedAt=[datetimeoffset]::Now.AddDays(-1)
Assert-Equal (Get-NightWorkModel $row).action.code 'continue'
Assert-Equal ((Get-NightWorkModel $row).parallel -like '*güncel kontrol gerekli*') $true
$row.session.prNumber=$null
$row.adviceHead=$current
Assert-Equal (Get-NightWorkModel $row).recommendationSource 'Yerel ajan önerisi'
$row.session.prNumber=2
$script:observed.verifiedAt=[datetimeoffset]::Now
$row.Remove('advice')
$script:observed.reviewThreads=@()
$script:observed.ciState='approval_required'
Assert-Equal (Get-NightWorkModel $row).action.code 'approvalMessage'
$robo=@{key='robo/a+b+1';work=@{repo='a/b';issueNumber=1;phase='published';handoffId='rh';turnId='rt';targetId='chat';checks=@(@{command='failing test';exitCode=1});prStatus=@{number=2;url='https://github.com/a/b/pull/2';headSha=$current;state='open';checkedAt=[datetimeoffset]::Now}}}
$script:observed.ciState='passed'
$robo.work.prStatus.author='roboclaw-bot'
$robo.work.prStatus.authorId=309084314
Assert-Equal (Get-NightWorkModel $robo).action.code 'Followup'
$robo.work.targetId='chat'
$robo.work.chatBlocker=@{targetId='chat';state='protected';previousTitle='PR #2 regression'}
Assert-Equal (Get-NightWorkModel $robo).action.code 'InspectChatBlocker'
$robo.work.chatBlocker.targetId='another-chat'
Assert-Equal (Get-NightWorkModel $robo).action.code 'Followup'
$robo.work.Remove('chatBlocker')
$robo.work.prStatus.authorId=$null
$robo.work.publication=@{pushed=$true}
Assert-Equal (Get-NightWorkModel $robo).action.code 'PrStatus'
$robo.work.prStatus.authorId=309084314
$robo.work.phase='pending';$robo.work.dispatchState='dispatched'
Assert-Equal (Get-NightWorkModel $robo).action.code 'Inspect'
Assert-Equal (Get-NightWorkModel $robo).mine $false
$robo.work.phase='published';$robo.work.prStatus.headSha=$past
$script:observed.verifiedAt=[datetimeoffset]::Now.AddDays(-2)
$script:observed.ciState='failed'
$model=Get-NightWorkModel $robo
Assert-Equal $model.head $past
Assert-Equal ($model.event -like '*CI başarısız*') $false
$script:observed.state='MERGED'
$script:observed.headRefOid=$past
Assert-Equal (Get-NightWorkModel $row).action.code 'detail'

# Existing user-owned PR with a completed no-patch follow-up, like #198572.
$turn=@{phase='blocked';dispatchState='settled';handoffId='follow';turnId='reply';guidanceTurnId='reply';canContinueWithoutPatch=$true;summary='Güncel main düzeltmeyi içeriyor.'}
$owned=@{key='robo/a+b+3';context=@{kind='pr';number=3;key='a+b+3'};advice='Güncel main ile birleştir ve iki CI koşusunu doğrula.';work=@{
  originKind='pull_request';repo='a/b';issueNumber=3;title='Örnek PR';phase='blocked';canRevise=$true;dispatchState='settled';targetId='chat';handoffId='root';turnId='first';guidanceTurnId='first';reportedCandidateSha=$past;summary='Eski tur.';
  prStatus=@{number=3;url='https://github.com/a/b/pull/3';state='open';headSha=$current;authorId=99;author='owner';checkedAt=[datetimeoffset]::Now.AddHours(-2)};
  prBinding=@{authorId=99;author='owner'};followups=@($turn)
}}
$script:observed=$null
$model=Get-NightWorkModel $owned
Assert-Equal $model.action.code 'Followup'
Assert-Equal $model.event $turn.summary
Assert-Equal $model.recommendation $owned.advice
Assert-Equal $model.recommendationSource 'Robo önerisi'
Assert-Equal ($model.previousCandidateNote -match 'bbbbbbbb') $true
$script:observed=@{state='CLOSED';number=3;headRefOid=$current;verifiedAt=[datetimeoffset]::Now.AddDays(-1)}
Assert-Equal (Get-NightWorkModel $owned).action.code 'Followup'
$script:observed.verifiedAt=[datetimeoffset]::Now
Assert-Equal (Get-NightWorkModel $owned).action.code 'detail'
$script:observed=$null
$owned.work.canRevise=$false
Assert-Equal (Get-NightWorkModel $owned).action.code 'detail'
$owned.work.canRevise=$true
$owned.adviceHead=$past
Assert-Equal (Get-NightWorkModel $owned).recommendationSource 'HUD önerisi'
$owned.Remove('adviceHead')
function Open-RoboPrFollowup($Context,$Work,$DraftOnly,[string]$Recommendation) {$script:preview=@{work=$Work;context=$Context;task=$Recommendation}}
Invoke-NightPrimary $model @{}
Assert-Equal $script:preview.task $owned.advice
Assert-Equal $script:preview.work.turnId 'first'
foreach ($guard in 'candidate','managedPublication','updateIntent','publication','publicationIntent','operatorPublication','reportedCandidateSha') {
  $turn[$guard]=@{guard=$true}
  Assert-Equal (Get-NightWorkModel $owned).action.code 'Inspect'
  $turn.Remove($guard)
}
$turn.dispatchState='dispatched'
Assert-Equal (Get-NightWorkModel $owned).action.code 'Inspect'
$turn.dispatchState='settled'
$turn.guidanceTurnId='previousTurn'
Assert-Equal (Get-NightWorkModel $owned).action.code 'Inspect'
$turn.guidanceTurnId='reply'
$turn.canContinueWithoutPatch=$false
Assert-Equal (Get-NightWorkModel $owned).action.code 'Inspect'
$turn.canContinueWithoutPatch=$true
$owned.Remove('advice')
Assert-Equal (Get-NightWorkModel $owned).recommendationSource 'HUD önerisi'

# The most recent blocked follow-up has a real reported SHA but no verified local patch.
$candidateRow=$owned.Clone()
$candidateRow.work=$owned.work.Clone()
$candidateRow.work.prBinding=@{author='owner';authorId=99;repo='a/b';number=3;fork='owner/b';branch='fix';base='main';url=$owned.work.prStatus.url}
$candidateRow.work.prStatus=$owned.work.prStatus.Clone()
$candidateRow.work.prStatus.fork='owner/b';$candidateRow.work.prStatus.branch='fix';$candidateRow.work.prStatus.base='main'
$candidateRow.work.chatKey='chat-key';$candidateRow.work.storeKey='store-key'
$candidateRow.advice='Aday üzerinde Vitest ve Oxlint çalıştır.'
$candidate=@{repo='a/b';issueNumber=3;prNumber=3;branch='fix';phase='blocked';dispatchState='settled';handoffId='follow';turnId='latest';guidanceTurnId='latest'
  chatKey='chat-key';storeKey='store-key';targetId='chat';artifactOwnerHandoffId='root';baseSha=$current;reportedCandidateSha=('c'*40)
  requestId='request';operation=@{id='op'};updatePullRequest=@{url=$candidateRow.work.prStatus.url;expectedHeadSha=$current}}
$candidateRow.work.followups=@($turn,$candidate)
$verifyModel=Get-NightWorkModel $candidateRow
Assert-Equal $verifyModel.action.code 'localVerification'
Assert-Equal $verifyModel.action.label 'Yerel doğrulamayı hazırla…'
Assert-Equal $verifyModel.owner 'Sende · yerel'
Assert-Equal $verifyModel.recommendationSource 'Robo önerisi'
Assert-Equal $verifyModel.recommendation $candidateRow.advice
Assert-Equal ($verifyModel.event -match 'cccccccc') $true
Assert-Equal ([string]$verifyModel.previousCandidateNote) ''
function Open-RoboLocalVerification($Context,$Work,$stamp) {$script:preparedFor=@($Context.number,$Work.followups[-1].turnId);$script:retryStamp=$stamp}
Invoke-NightPrimary $verifyModel @{}
Assert-Equal ($script:preparedFor -join '/') '3/latest'
$candidate.localVerification=@{version=1;sourceHandoffId='follow';sourceTurnId='latest';candidateSha=$candidate.reportedCandidateSha;prHeadSha=$current;requestId='local-1';targetId='acp-local';phase='starting';message='Yerel kontrollere hazırlanıyor.'}
foreach($phase in 'starting','running','uncertain','reported','blocked','failed') {
  $candidate.localVerification.phase=$phase
  $candidate.localVerification.summary=if ($phase -eq 'reported') {'Vitest ve Oxlint sonuçları raporlandı.'}
  $m=Get-NightWorkModel $candidateRow
  Assert-Equal $m.action.code 'localVerificationStatus'
  Assert-Equal $m.mine ($phase -notin @('starting','running'))
  Assert-Equal ($m.owner -eq 'Yerel ajan') ($phase -in @('starting','running'))
  Assert-Equal ($m.event -match 'cccccccc') $true
  Assert-Equal $m.recommendationSource $(if ($phase -eq 'reported') {'Yerel ajan raporu'} else {'Yerel doğrulama'})
  Assert-Equal ($m.recommendation -ceq $candidateRow.advice) $false
  if ($phase -eq 'reported') {Assert-Equal $m.recommendation $candidate.localVerification.summary}
}
$script:preparedFor=$null
Invoke-NightPrimary $m @{}
Assert-Equal ($script:preparedFor -join '/') '3/latest'
$v=$candidate.localVerification
$v.phase='reported'
$v.independentTestRun=@{candidateSha=$v.candidateSha;summary='Vitest passed, Oxlint max-lines';checks=@(
  @{exitCode=0;log='vitest-0123456789abcdef.log'},@{exitCode=1;log='oxlint-0123456789abcdef.log'})}
$lintModel=Get-NightWorkModel $candidateRow
Assert-Equal $lintModel.action.label "Lint düzeltmesini Robo’ya gönder"
function Start-RoboVerificationRead($ctx,$work,$turn,$mode) {$script:lintPreview=@($ctx.number,$turn.turnId,$mode)}
Invoke-NightPrimary $lintModel @{}
Assert-Equal ($script:lintPreview -join '/') '3/latest/lint-preview'
$v.independentTestRun.candidateSha=('f'*40)
Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'localVerificationStatus'
$v.Remove('independentTestRun')
$v.phase='failed';$v.handoffId='ended';$v.turnId='ended-turn';$v.checkedAt='2026-12-07T02:15:53.004Z'
$failedModel=Get-NightWorkModel $candidateRow
Assert-Equal $failedModel.action.label 'Yerel doğrulamayı yeniden dene…'
Assert-Equal ($failedModel.recommendation -match 'cccccccc.*Vitest ve Oxlint') $true
Invoke-NightPrimary $failedModel @{}
Assert-Equal $script:retryStamp $v.checkedAt
$v.Remove('handoffId');$v.Remove('turnId')
$v.phase='blocked';$v.checkedAt='2026-12-07T02:15:53.004Z'
foreach ($attempted in @($null,'false',0,$true)) {
  $v.dispatchAttempted=$attempted
  Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'localVerificationStatus'
}
$v.dispatchAttempted=$false
$retryModel=Get-NightWorkModel $candidateRow
Assert-Equal $retryModel.action.code 'localVerificationRetry'
Assert-Equal $retryModel.action.label 'Yerel doğrulamayı yeniden hazırla…'
Assert-Equal $retryModel.recommendation $v.message
Invoke-NightPrimary $retryModel @{}
Assert-Equal $script:retryStamp $v.checkedAt
$v.checkedAt=[datetimeoffset]::Parse('2026-12-07T05:15:53.004+03:00')
Assert-Equal (Get-NightWorkModel $candidateRow).action.retryCheckedAt $script:retryStamp
$v.checkedAt=$null
Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'localVerificationStatus'
$candidate.localVerification.sourceTurnId='older'
Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'Inspect'
$candidate.Remove('localVerification')
foreach ($field in 'managedPublication','updateIntent','operatorPublication','candidate') {
  $candidate[$field]=@{pending=$true};Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'Inspect';$candidate.Remove($field)
}
foreach ($field in 'guidanceTurnId','artifactOwnerHandoffId','chatKey','baseSha','targetId','branch') {
  $saved=$candidate[$field];$candidate[$field]='other';Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'Inspect';$candidate[$field]=$saved
}
$script:observed=@{state='open';headRefOid=$past;verifiedAt=[datetimeoffset]::Now}
Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'PrStatus'
$script:observed=$null
$candidateRow.work.prStatus.authorId=77;Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'Inspect';$candidateRow.work.prStatus.authorId=99
$candidateRow.work.followups+=@{phase='pending';dispatchState='dispatched'}
Assert-Equal (Get-NightWorkModel $candidateRow).action.code 'Inspect'

# Layout the actual WPF cards, including a narrow sibling of an expanded card.
function New-BadgePill {$badge=[Windows.Controls.Border]::new();return $badge}
function ConvertFrom-BrushHex {[Windows.Media.Brushes]::White}
function Set-StyledButton {}
foreach ($layout in @(@(360,$true),@(370,$false),@(980,$false))) {
  $list=[Windows.Controls.StackPanel]::new()
  Add-NightCard $list $model @{} $layout[1]
  $frame=$list.Children[0];$frame.Measure([Windows.Size]::new($layout[0],[double]::PositiveInfinity))
  $guide=@($frame.Child.Children | Where-Object {[Windows.Automation.AutomationProperties]::GetAutomationId($_) -ceq ('NightRecommendation-'+$owned.key)})
  Assert-Equal $guide.Count 1
  Assert-Equal $guide[0].Visibility 'Visible'
  Assert-Equal $guide[0].TextWrapping 'Wrap'
  Assert-Equal (($guide[0].Inlines | ForEach-Object Text) -join '') ('Robo önerisi · '+$model.recommendation)
  Assert-Equal ([Windows.Automation.AutomationProperties]::GetName($guide[0])) ('Robo önerisi · '+$model.recommendation)
  $primary=@(Get-NightButtons $frame|Where-Object {[Windows.Automation.AutomationProperties]::GetAutomationId($_) -ceq ('NightPrimary-'+$owned.key)})
  Assert-Equal $primary.Count $(if($layout[1]){0}else{1})
}
Write-Output 'Night panel action and evidence projections passed.'
