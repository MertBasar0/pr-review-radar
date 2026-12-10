$ErrorActionPreference='Stop'
. "$PSScriptRoot/../scripts/robo-pr-guidance.ps1"
function Get-WorkText($Turkish,$English) {$English}
function Assert($Value,$Label) {if (!$Value) {throw $Label}}

$tree='a'*40
$base='b'*40
$head='c'*40
$files=@('src/a.ts','test/a.test.ts')
$work=@{repo='org/r';issueNumber=12;handoffId='h';turnId='t';targetId='robo-a';baseSha=$base;
  candidate=@{sha='d'*40;treeSha=$tree;baseSha=$base;files=$files}}
$pr=@{author='roboclaw-bot';authorId=309084314;number=8;url='https://github.com/org/r/pull/8';headSha=$head;state='open';changedFiles=3;approvedPatch=$false}
$proof=@{handoffId='h';turnId='t';repo='org/r';issueNumber=12;number=8;baseSha=$base;tree=$tree;files=$files;
  verifiedHeadSha='e'*40;verifiedAt='2026-12-01T10:10:00Z'}
$work.prStatus=$pr
$guidance=Get-RoboPrGuidance $work
Assert ($guidance.stage -eq 'local' -and !$guidance.action) 'A candidate alone does not prove delivery to Robo'
$work.operatorPublication=@{marker='m';repo='org/r';targetId='robo-a';issueNumber=12;handoffId='h';turnId='t';baseSha=$base;treeSha=$tree;files=$files;phase='manual'}
Assert ((Get-RoboPrGuidance $work).stage -eq 'prepared') 'Manual instruction does not prove dispatch'
$work.operatorPublication.phase='sent'
Assert ((Get-RoboPrGuidance $work).stage -eq 'authorized') 'Recognize delivery without claiming publication'
$work.operatorPublication.phase='reported';$work.operatorPublication.reportedPrUrl=$pr.url
Assert ((Get-RoboPrGuidance $work).stage -eq 'reported') 'A reported URL does not prove publication'
$pr.roboProof=$proof
$guidance=Get-RoboPrGuidance $work $head
Assert ($guidance.stage -eq 'published' -and $guidance.history -match 'Robo published' -and $guidance.action -eq 'inspect-patch') 'Historic publication survives subsequent changes'
Assert ($guidance.task.Contains($head) -and $guidance.task.Contains($proof.verifiedHeadSha) -and $guidance.task -match 'read-only') 'The follow-up must bind both exact heads'
Assert ($guidance.current -match '2 files.*3 at') 'Show actual and approved counts'
Assert (!(Get-RoboPrGuidance $work ('f'*40)).task) 'Stale observation should not propose a comparison at the wrong head'
$pr.changedFiles=2
Assert ((Get-RoboPrGuidance $work).action -eq 'inspect-patch') 'Equal counts do not prove equivalence'
$pr.approvedPatch=$true
Assert (!(Get-RoboPrGuidance $work).action) 'No mismatch action when equivalence was verified'
$pr.approvedPatch=$false;$pr.state='closed'
Assert (!(Get-RoboPrGuidance $work).action) 'Closed PR is not an active work item'
$pr.state='open';$proof.turnId='old turn'
Assert ((Get-RoboPrGuidance $work).stage -eq 'reported') 'Refuse a proof from another turn'
$proof.turnId='t';$proof.files=@('SRC/a.ts','test/a.test.ts')
Assert ((Get-RoboPrGuidance $work).stage -ne 'published') 'Git paths are case-sensitive'
$proof.files=$files;$pr.authorId=3
Assert ((Get-RoboPrGuidance $work).stage -ne 'published') 'Other author ID cannot prove a Robo publication'
$work.Remove('operatorPublication');$work.Remove('prStatus')
$work.managedPublication=@{repo='org/r';targetId='robo-a';issueNumber=12;parentHandoffId='h';sourceTurnId='t';
  baseSha=$base;sourceSha=$work.candidate.sha;treeSha=$tree;phase='gate'}
Assert ((Get-RoboPrGuidance $work).stage -eq 'prepared') 'Managed gate is waiting for approval'
$work.managedPublication.approvedSha=$work.candidate.sha
$work.managedPublication.approvedTurnId='managed gate'
Assert ((Get-RoboPrGuidance $work).stage -eq 'authorized') 'A matching saved approval is distinct from verified publication'
Write-Host 'Robo PR provenance and scope checks passed.'
