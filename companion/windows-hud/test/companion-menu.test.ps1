# Run with pwsh -NoProfile -STA -File companion/windows-hud/test/companion-menu.test.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
. (Join-Path $PSScriptRoot '../scripts/companion-workflow.ps1')
. (Join-Path $PSScriptRoot '../scripts/companion-card.ps1')

function Assert-That([bool]$Condition, [string]$Reason) {
  if (-not $Condition) { throw $Reason }
}

$script:language = 'en'
function Get-EffectiveLang { $script:language }
function Reload-LocalAuxState {}
function Update-HudView {}
function ConvertFrom-BrushHex { [System.Windows.Media.Brushes]::White }
function Set-StyledButton {}
function Show-WorkResult($Result, $Title) { Assert-That ([bool]$Result.ok) "Unexpected error shown in $Title" }
function Start-Process { throw 'Opening an external application during the smoke test' }
function Read-JsonFileSafe($Name) {
  if (Test-Path -LiteralPath $Name) { Get-Content -Raw -LiteralPath $Name | ConvertFrom-Json }
}

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$HudRoot = Join-Path $tempRoot ('radar-menu-test-' + [Guid]::NewGuid().ToString('N'))
$StateDir = Join-Path $HudRoot 'state'
$ActiveSessionsPath = Join-Path $StateDir 'handoffs/active-sessions.json'
$dir = [IO.Directory]::CreateDirectory((Join-Path $StateDir 'handoffs')).FullName
$script:calls = [Collections.Generic.List[string]]::new()
$script:decisions = [Collections.Generic.Queue[bool]]::new()
$script:dialogs = [Collections.Generic.List[object]]::new()
$script:cleanupEligible = $true
$script:draftKind = 'pr_comment'

function Show-WorkDocument($Title, $Body, $Action, $Editable) {
  $script:dialogs.Add(@{ title = $Title; body = $Body; action = $Action })
  if (-not $Action) { return }
  if (-not $script:decisions.Count) { throw "Unexpected decision requested in $Title" }
  if ($script:decisions.Dequeue()) {
    if ($Editable) { return 'edited body' }
    return $Body
  }
}

function Invoke-WorkJson($ScriptPath, $Arguments) {
  $a = @($Arguments)
  $mode = $a[[Array]::IndexOf($a,'--mode') + 1]
  $script:calls.Add($a -join ' ')
  switch ($mode) {
    'cleanup-preview' { return @{ ok=$true; approvalHash='tree-hash'; localSha='local-head'; remoteSha='pr-head';
      ahead=0; behind=2; ignoredDirectories=@('node_modules/'); canClean=$script:cleanupEligible; canSync=(-not $script:cleanupEligible) } }
    'cleanup-worktree' { return @{ ok=$true } }
    'sync-worktree' { return @{ ok=$true } }
    'prepare-draft' {
      $p = $a[[Array]::IndexOf($a,'--body-file') + 1]
      Assert-That (([IO.File]::ReadAllText($p)) -ceq 'edited body') 'Prepared body differs from user edit'
      $script:draftFile = $p
      return @{ ok=$true; approvalHash='body-hash'; id='draft-id'; body='frozen text'; target=20; kind=$script:draftKind; headSha='pr-head' }
    }
    'send-draft' {
      if ($script:draftKind -eq 'pr_body') {
        return @{ ok=$false; code='NATIVE_EDIT_REQUIRED'; body='frozen text'; url='https://github.com/owner/repo/pull/20' }
      }
      return @{ ok=$true; status='awaiting_review' }
    }
    default { throw "Unexpected command $mode" }
  }
}

try {
  $session = @{ repo='owner/repo'; issueNumber=10; prNumber=20; prUrl='https://github.com/owner/repo/pull/20';
    handoffId='h'; turnId='t'; requestId='q'; phase='settled'; turnNumber=8; remainingTurnBudget=0;
    worktreePath=(Join-Path $HudRoot 'fixture-worktree') }
  $open = @{ state='OPEN'; headRefOid='pr-head'; verifiedAt='2026-01-02T00:00:00Z'; failingCheckUrls=@('https://checks.example/10');
    latestExternalComment=@{author='reviewer';url='https://comments.example/10';excerpt='test the timeout';updatedAt='2026-01-01T00:00:00Z'} }
  $closed = @{state='MERGED'}
  foreach ($locale in @('en','tr')) {
    $script:language = $locale
    $openMenu = Get-SessionMenu $session $null $open
    $closedMenu = Get-SessionMenu $session $null $closed
    $headers = @($closedMenu.Items | ForEach-Object Header)
    $update = Get-WorkText 'Dal güncellemesini incele…' 'Review branch update…'
    $drafts = Get-WorkText 'Yorum taslaklarını incele…' 'Review comment drafts…'
    Assert-That ($openMenu.Items.Header -contains $update) 'Open PR lost its update action'
    $followup = Get-WorkText 'CI hatasını incele' 'Investigate failing CI'
    Assert-That ($openMenu.Items.Header -contains $followup) 'Legacy quota hid the follow-up menu'
    $continue = Get-WorkText 'Devam' 'Continue'
    $retry = Get-WorkText 'Doğrulamayı dene' 'Retry verification'
    $turn = (Get-WorkText 'Tur' 'Turn') + ' 8'
    foreach ($pending in @($true,$false)) {
      $card = $session.Clone()
      $card.verificationPending = $pending
      if ($pending) { $card.phase = 'verification_pending' }
      $panel = [System.Windows.Controls.StackPanel]::new()
      Add-LinkedSessionCard $card @{} $null $panel
      $rows = $panel.Children[0].Child.Children
      $labels = $rows[$rows.Count-1].Children.Content
      Assert-That (($labels -contains $continue) -eq (-not $pending)) 'Wrong continue action on the card'
      Assert-That (($labels -contains $retry) -eq $pending) 'Wrong verification action on the card'
      Assert-That (($rows.Text -join ' ') -match [regex]::Escape($turn)) 'Missing current turn number'
      Assert-That (($rows.Text -join ' ') -notmatch 'Kalan tur|Turns left') 'Obsolete quota shown'
      Assert-That ($labels -notcontains (Get-WorkText 'Yeni handoff' 'Renew handoff')) 'Obsolete renewal shown'
      $actions = Get-SessionMenu $card $null $open
      Assert-That (($actions.Items.Header -contains $followup) -eq (-not $pending)) 'Wrong follow-up menu while verifying'
    }
    $publishBtn = Get-WorkText 'PR aç' 'Open PR'
    foreach ($vState in @('verified', $null, 'unverified')) {
      $unpub = $session.Clone()
      $unpub.prNumber = $null
      $unpub.prUrl = $null
      $unpub.phase = 'settled'
      $unpub.verificationPending = $false
      $unpub.verificationState = $vState
      $panel2 = [System.Windows.Controls.StackPanel]::new()
      Add-LinkedSessionCard $unpub @{} $null $panel2
      $rows2 = $panel2.Children[0].Child.Children
      $labels2 = $rows2[$rows2.Count-1].Children.Content
      Assert-That ($labels2 -contains $continue) 'Missing Continue action on settled un-PRd session'
      $expectPublish = ($vState -ne 'unverified')
      Assert-That (($labels2 -contains $publishBtn) -eq $expectPublish) "Wrong Open PR button visibility for verificationState='$vState'"
    }
    Assert-That ($headers -notcontains $update -and $headers -notcontains $drafts) 'Archived PR offers publication actions'
    Assert-That ($headers -contains (Get-WorkText 'Çalışma klasörünün durumunu incele…' 'Review worktree status…')) 'Maintenance missing from archive'
    $evidence = Get-ActionEvidence 'Review' $session $null $open
    foreach ($marker in @('pr-head','https://checks.example/10','https://comments.example/10','test the timeout')) {
      Assert-That ($evidence.Contains($marker)) "Missing evidence $marker"
    }
  }
  $script:language = 'en'

  $indexEntry = $session.Clone(); $indexEntry.phase='running'
  ConvertTo-Json -InputObject @($indexEntry) | Set-Content -LiteralPath $ActiveSessionsPath
  $session | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dir 'session-issue-10.json')
  $projected = @(Read-SessionProjection)
  Assert-That ($projected.Count -eq 1 -and $projected[0].phase -eq 'settled') 'Stale session index eclipsed current worker record'
  Assert-That ($null -eq $projected[0].remainingTurnBudget) 'Legacy budget leaked into the HUD projection'

  $receipt = @{repo='owner/repo';issueNumber=10;prNumber=20;turnId='t';handoffId='h';status='awaiting_review';
    sentAt='2026-01-02T00:00:00Z';headSha='pr-head';url='https://comments.example/11'}
  $receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dir 'operator-state-issue-10.json')
  Assert-That ((Get-OperatorReceipt $session $open).url -eq $receipt.url) 'Missing current receipt'
  foreach ($changed in @($closed,@{state='OPEN';headRefOid='new-head'},@{state='OPEN';latestExternalComment=@{updatedAt='2026-01-03T00:00:00Z'}})) {
    Assert-That ($null -eq (Get-OperatorReceipt $session $changed)) 'Stale review receipt survived a newer signal'
  }
  $review=$receipt.Clone(); $review.kind='rereview'; $review.headSha='a'*40
  $review.url='https://github.com/owner/repo/pull/20#issuecomment-9'
  $review | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dir 'operator-state-issue-10.json')
  $e=@{state='OPEN';headRefOid=$review.headSha;commentRevisions=@()}
  Assert-That ((Get-OperatorReceipt $session $e).reviewStage -eq 'sent') 'An outbound request alone is not a completed review'
  $e.commentRevisions+=@{author='clawsweeper';body='<!-- clawsweeper-command-ack:9 --> queued';updatedAt='2026-01-03T00:00:00Z'}
  Assert-That ((Get-OperatorReceipt $session $e).reviewStage -eq 'queued') 'Missing review acknowledgement'
  $e.commentRevisions+=@{author='clawsweeper';body="<!-- clawsweeper-review-version sha=$($review.headSha) -->";updatedAt='2026-01-03T00:01:00Z'}
  Assert-That ((Get-OperatorReceipt $session $e).reviewStage -eq 'completed') 'Review result at the current head was not recognized'

  $script:decisions.Enqueue($false)
  Show-WorktreeMaintenance $session
  Assert-That ($script:calls.Count -eq 1 -and $script:calls[0].Contains('cleanup-preview')) 'Canceled maintenance performed writes'
  Assert-That ($script:dialogs[0].body.Contains('node_modules/') -and $script:dialogs[0].body.Contains('local-head')) 'Incomplete maintenance preview'
  foreach ($mode in @('cleanup-worktree','sync-worktree')) {
    $script:cleanupEligible = $mode -eq 'cleanup-worktree'
    $script:decisions.Enqueue($true)
    Show-WorktreeMaintenance $session
    Assert-That ($script:calls[-1].Contains("$mode --approval-hash tree-hash")) 'Mutation used the wrong preview or operation'
  }
  $script:calls.Clear()
  $script:decisions.Enqueue($true); $script:decisions.Enqueue($false)
  Show-PublicationDraft $session $null
  Assert-That ($script:calls.Count -eq 1 -and $script:calls[0].Contains('prepare-draft')) 'Draft sent after cancellation'
  Assert-That (-not (Test-Path -LiteralPath $script:draftFile)) 'Edited draft scratch file remains'
  $script:decisions.Enqueue($true); $script:decisions.Enqueue($true)
  Show-PublicationDraft $session $null
  Assert-That ($script:calls[-1].Contains('send-draft --id draft-id --approval-hash body-hash')) 'Draft approval mismatch'
  Assert-That ($script:dialogs[-1].body -ceq 'frozen text' -and $script:dialogs[-1].title.Contains('pr-head')) 'Incorrect frozen preview'
  $script:draftKind='pr_body'
  $script:decisions.Enqueue($true); $script:decisions.Enqueue($true); $script:decisions.Enqueue($false)
  Show-PublicationDraft $session @{id='p';kind='pr_body';target=20;body='suggestion'}
  Assert-That ($script:dialogs[-1].action -eq 'Copy text and open PR' -and $script:dialogs[-1].body -ceq 'frozen text') 'Missing native PR editor handoff'
  Assert-That ($script:decisions.Count -eq 0) 'Unconsumed confirmation'
  'Passed: bilingual WPF menus, session projection, review receipts, evidence, approved maintenance and publication previews.'
} finally {
  $resolved = (Resolve-Path -LiteralPath $HudRoot).Path
  if ([IO.Path]::GetDirectoryName($resolved).TrimEnd('\','/') -ne $tempRoot.TrimEnd('\','/') -or [IO.Path]::GetFileName($resolved) -notmatch '^radar-menu-test-[a-f0-9]{32}$') {
    throw "Unexpected test directory $resolved"
  }
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
