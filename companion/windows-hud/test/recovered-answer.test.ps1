$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../scripts/companion-workflow.ps1')
$HudRoot = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$StateDir = Join-Path $HudRoot 'state'
$script:lang = 'tr'
function Get-EffectiveLang { $script:lang }
function Read-JsonFileSafe($p) {
  if (Test-Path -LiteralPath $p) { return (Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json) }
}
$script:dialogs = [Collections.Generic.List[object]]::new()
function Show-WorkDocument($Title,$Body,$Action,$Editable) {
  $script:dialogs.Add([pscustomobject]@{Title=$Title; Body=$Body; Action=$Action})
  if ($Action -and $script:viewOriginal) { return 'open' }
}
function Show-BridgeOperation { throw 'A stored response must not contact the bridge' }
try {
  $s = [pscustomobject]@{repo='test/project';issueNumber=3;requestId='req';handoffId='h';turnId='t';runId='r';turnNumber=7}
  $folder = [IO.Directory]::CreateDirectory((Join-Path $StateDir 'handoffs/turns/test/project/3/h')).FullName
  $answer = 'Original reply.'
  $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($answer)))
  $reply = $s | Select-Object *,@{n='rawReplyText';e={$answer}}
  $reply | ConvertTo-Json | Set-Content (Join-Path $folder 't.json') -Encoding utf8
  $tr = @{ language='tr'; rawReplySha256=$hash; handoffId='h'; turnId='t'; body='Türkçe cevap.' }
  $sidecar = Join-Path $folder 't.tr.json'
  $tr | ConvertTo-Json | Set-Content $sidecar -Encoding utf8
  $script:viewOriginal = $true
  Show-SessionAnswer $s
  if($dialogs.Count -ne 2 -or $dialogs[0].Body -cne $tr.body -or $dialogs[1].Body -cne $answer) {throw 'Translated/original toggle failed'}
  $dialogs.Clear(); $script:lang='en'
  Show-SessionAnswer $s
  if($dialogs.Count -ne 1 -or $dialogs[0].Body -cne $answer) {throw 'English original unavailable'}
  $dialogs.Clear(); $script:lang='tr'; $tr.rawReplySha256='0'*64
  $tr | ConvertTo-Json | Set-Content $sidecar -Encoding utf8
  Show-SessionAnswer $s
  if($dialogs.Count -ne 1 -or $dialogs[0].Body -cne $answer) {throw 'Stale translation was shown'}
  $s.runId='other'
  if (Show-LocalTurnAnswer $s) {throw 'Different run was accepted'}
  Write-Output 'Passed: recovered reply, Turkish view, original, stale translation and turn ownership.'
} finally { [IO.Directory]::Delete($HudRoot,$true) }
