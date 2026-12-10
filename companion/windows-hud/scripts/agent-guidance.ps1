# New receipts already contain the recommendation. Older receipts and verified
# translations can still provide a labelled next step without opening the bridge.
function Get-LegacyAgentRecommendation([string]$Body) {
  $fence=$null
  $awaitText=$false
  foreach ($line in ($Body -split '\r?\n')) {
    $value=$line.Trim()
    if ($value -match '^(`{3,}|~{3,})') {
      $delimiter=$Matches[1]
      if (!$fence) {$fence=$delimiter}
      elseif ($delimiter[0] -eq $fence[0] -and $delimiter.Length -ge $fence.Length) {$fence=$null}
      $awaitText=$false
      continue
    }
    if ($fence -or !$value) {continue}
    if ($value.StartsWith('>') -or $line -match '^( {4}|\t)') {$awaitText=$false; continue}
    if ($value -match '^(?:#{1,6}\s+|[-*]\s+)?(?:\*{1,2})?(?:önerilen sonraki adım|sonraki adım|sıradaki adım|önerim|recommended next step|next step)(?:\*{1,2})?\s*(?::\s*(?:\*{1,2})?\s*|$)(.*)$') {
      $value=$Matches[1]
      $awaitText=!$value
      if ($awaitText) {continue}
    } elseif ($awaitText -and !$value.StartsWith('#')) {$value=$value -replace '^[-*]\s+',''}
    else {$awaitText=$false; continue}
    $value=($value -replace '\[([^\]]+)\]\(https?://[^)]+\)','$1' -replace '[`*]','').Trim()
    $first=[regex]::Match($value,'^.*?[.!?](?=\s+\p{Lu}|$)')
    if ($first.Success) {$value=$first.Value}
    if ($value.Length -gt 420) {$value=($value.Substring(0,419) -replace '\s+\S*$','')+'…'}
    return $value
  }
}

function Get-NightAgentRecommendation($Row) {
  $s=$Row.session
  if ($s) {
    if (!$s.requestId -or !$s.handoffId -or !$s.turnId -or !$StateDir -or
        $s.repo -notmatch '^[\w.-]+/[\w.-]+$' -or ($s.repo -split '/' -match '^\.+$') -or
        [string]$s.issueNumber -notmatch '^[1-9]\d*$' -or $s.handoffId -notmatch '^[\w-]+$' -or $s.turnId -notmatch '^[\w-]+$') {return}
    $file=Join-Path $StateDir "handoffs/turns/$($s.repo)/$($s.issueNumber)/$($s.handoffId)/$($s.turnId).json"
    $r=Read-JsonFileSafe $file
    if (!$r -or $r.repo -ne $s.repo -or $r.issueNumber -ne $s.issueNumber -or $r.handoffId -cne $s.handoffId -or
        $r.turnId -cne $s.turnId -or $r.requestId -cne $s.requestId -or $r.runId -cne $s.runId) {return}
    $text=$r.recommendation
    if (!$text) {$text=Get-LegacyAgentRecommendation $r.rawReplyText}
    if ($r.rawReplyText -and (Get-EffectiveLang) -eq 'tr') {
      $tr=Read-JsonFileSafe ([IO.Path]::ChangeExtension($file,'tr.json'))
      if ($tr.body -and $tr.language -eq 'tr' -and $tr.turnId -ceq $r.turnId -and $tr.handoffId -ceq $r.handoffId) {
        $digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes([string]$r.rawReplyText)))
        if ($tr.rawReplySha256 -eq $digest) {
          $translated=Get-LegacyAgentRecommendation $tr.body
          if ($translated) {$text=$translated}
        }
      }
    }
    $source='local'; $head=$r.headSha
  } elseif ($Row.work) {
    $w=$Row.work
    $t=@($w.followups | Where-Object {$_}) | Select-Object -Last 1
    if (!$t) {$t=$w}
    if (!$t.handoffId -or !$t.turnId -or $t.guidanceTurnId -cne $t.turnId) {return}
    $text=$t.recommendation; $source='robo'; $head=$t.baseSha
  } elseif ($Row.consult) {
    $c=$Row.consult
    $t=@($c.turns | Where-Object {$_}) | Select-Object -Last 1
    if (!$c.handoffId -or !$c.turnId -or $c.turnId -cne $t.turnId) {return}
    $text=if ($t.recommendation) {$t.recommendation} else {Get-LegacyAgentRecommendation $t.answer}
    $source='robo'; $head=$null
  }
  if ($text -is [string] -and $text.Trim()) {return @{text=$text.Trim();source=$source;headSha=$head}}
}

# A new GitHub head in the radar feed invalidates the attached PR snapshot. Restore
# that binding once, outside the UI thread; the send operation still verifies it again.
$script:GuidancePrTried=@{}
$script:GuidancePrQueue=@()
function Set-GuidancePrRefreshQueue($Models) {
  if (!$script:AutoRefresh -or $SavePreview) {$script:GuidancePrQueue=@(); return}
  $script:GuidancePrQueue=@(foreach ($model in $Models) {
    $work=$model.row.work
    if ($model.action.code -ne 'PrStatus' -or !$work.handoffId -or !$work.turnId -or !$work.prStatus.number) {continue}
    $key="$($model.key)|$($work.handoffId)|$($work.turnId)|$($model.head)|$($work.prStatus.headSha)"
    if (!$script:GuidancePrTried.ContainsKey($key)) {
      @{key=$key;context=$model.row.context;handoff=$work.handoffId;turn=$work.turnId}
    }
  })
}

function Update-GuidancePrRefreshQueue {
  $job=$script:GuidancePrRefresh
  if ($job) {
    if (!$job.process.HasExited -or !$job.output.IsCompleted) {return}
    try {
      $result=$job.output.Result | ConvertFrom-Json -ErrorAction Stop
      if ($result.ok) {Update-HudView}
    } catch {Write-Verbose "PR snapshot: $_"}
    finally {$job.process.Dispose(); $script:GuidancePrRefresh=$null}
  }
  if (!$script:AutoRefresh -or !$script:GuidancePrQueue.Count -or $SavePreview) {return}
  $item=$script:GuidancePrQueue[0]
  $script:GuidancePrQueue=@($script:GuidancePrQueue | Select-Object -Skip 1)
  if ($script:GuidancePrTried.ContainsKey($item.key)) {return}
  $script:GuidancePrTried[$item.key]=$true
  try {
    $script:GuidancePrRefresh=New-RoboCommandProcess 'robo-work.mjs' $item.context 'pr-status' @('--expected-handoff-id',$item.handoff,'--expected-turn-id',$item.turn) ''
  } catch {Write-Verbose "PR snapshot: $_"}
}
