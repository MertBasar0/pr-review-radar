# PR Review Radar · Windows HUD

## Focus Stage / Odak Sahnesi · 2026.12.18.1

[**Download the Windows ZIP**](https://github.com/MertBasar0/pr-review-radar/releases/download/hud-v2026.12.18.1/Radar-HUD-2026.12.18.1-win-x64.zip) · [First launch and updates](START-HERE.md)

Extract the entire package to a writable folder and open **Start-Radar.cmd**. The portable build includes the compiled UI and desktop host. GitHub source archives require the build below.

### English screenshots

Sample PRs in the two Atlas themes show a conflict handoff and a request for CI approval.

[![Conflict handoff in Atlas Graphite](screenshots/2026.12.18.1/conflict.png)](screenshots/2026.12.18.1/conflict.png)

[![CI approval in Atlas](screenshots/2026.12.18.1/approval.png)](screenshots/2026.12.18.1/approval.png)

### Build from source

Run on Windows x64 with Node.js 24+, Git, authenticated GitHub CLI, WebView2, PowerShell 7, pnpm and the .NET 10 SDK (Desktop Runtime for a prebuilt host). Configure Clawhandoff and a worker for local tasks. Robo is disabled in the standard launcher.

1. In `companion/windows-hud`, check `gh auth status` and sign in if needed.
2. Build and test from PowerShell.

   ```powershell
   ./Build-OdakSahnesi.ps1
   ./Build-Launcher.ps1
   node --test "core/test/*.test.ts"
   ```

3. Run `Start-Radar.cmd` to initialize your account and repository, then launch the app. Optionally run `./Install-Shortcuts.ps1`. Open the same database again to show a hidden window. Use **Exit** in the tray before replacing files. Back up `state/` with Radar closed.
4. Use the header to change language (Turkish or English), theme, palette and width. Agent replies, user text and historical records retain their original language. Some diagnostics and task templates remain in Turkish.

The pilot is opt-in. Once enabled, it scans, claims, starts the selected worker, pushes and opens a PR without another prompt. A lost create response is reconciled against the author, branch and commit. The pilot does not independently certify a passing test suite. Manual publication retains its existing approval flow.

Checks are tied to the observed PR head. An isolated ci-gate failure links to GitHub checks. Pending approval evidence is best effort, limited to the first 100 pending repository runs. A stale local checkout or changed session stops a manual dispatch before sending. External worktrees are preserved during cleanup.

## Legacy Relay reference

The following notes describe the earlier PowerShell interface, retained for compatibility. Its launch instructions and control names apply to Relay only.

# PR Review Radar — Windows Sticky Note HUD

A compact WPF + System Tray desktop sticky-note companion for `@mertbasar0/pr-review-radar`, powered by [`pr-radar-engine.mjs`](../../templates/pr-review-radar/workspace/scripts/pr-radar-engine.mjs), [`resolve-mergeability.mjs`](../../templates/pr-review-radar/workspace/scripts/resolve-mergeability.mjs), and [`watch-and-vet-engine.mjs`](../../templates/pr-review-radar/workspace/scripts/watch-and-vet-engine.mjs).

## Features

### Continue an existing PR with Robo · 2026.12.06.2

In **Radar**, open your authored PR's **PR’ı Robo oturumuna bağla…** action. Choose a saved conversation or open a new Robo chat and paste its URL. Review the source branch, current commit and first task. After you send it, the PR has a card in **İşler** for replies, diffs and follow-up tasks. Updating the existing branch uses the verified GitHub account after a separate approval. **Robo’ya danış** also accepts a new chat URL for an initial question. Later questions in that consultation stay in its original conversation.

If a previous turn holds the conversation, choose **Bekleyen turu incele**. The card identifies the turn and can show a saved reply for the same PR. Retrying its Git verification updates the local checkpoint. Starting the next task is a separate action.

### Gece paneli · 2026.12.06.1

The HUD opens on the work-session list. **Radar** switches to the existing issue launcher, focus report and PR filters. **İşler / Work** returns to the session list. Opening time determines the order across both local and Robo jobs. Select a card heading for in-place details or use the arrow keys to move between jobs. Escape returns to the compact list. At wide sizes the selected job opens beside the list.

The main action and its effect follow the state of the current turn and PR. A local review task can be saved while its previous turn is still awaiting verification. Published Robo jobs can start a follow-up in their recorded chat against the current open PR. Reviewing the stored reply does not open Chrome. Delivery, branch updates and GitHub comments have separate controls. GitHub checks carry the PR commit. Agent-reported tests belong to the work candidate.

- **Compact Sticky HUD + Instant Global Hotkey (`Ctrl + Alt + R`):** Show or hide the sticky note from any window in 0ms (`Ctrl + Alt + Shift + R` automatic fallback).
- **In-HUD Surface Focus & Collapsible Brief:** Enter any area/topic in the top input bar to have your local AI agent (`OpenClaw`, `Codex`, `Gemini`, `Claude`, or `Ollama`) scan all-time PR/issue/commit history, re-aim radar focus automatically, and generate a **collapsible** brief (current state commentary, contribution opportunities, and active developers) without expanding your compact HUD footprint.
- **Tracked Delta Watcher & 5-Gate Candidate Vetter (`ADAY / İZLEME`):** Surfaces real-time deltas on tracked PRs/issues and vets unclaimed `clawsweeper:queueable-fix` candidates across all 5 collision gates, highlighting priority ownership areas (`⭐ ÖNCELİKLİ ALAN`).
- **One-Click Preview `clawhandoff` + Ownership Claim (Stage 1):** Pick any vetted candidate (or enter an `#issue` directly), preview/edit the GitHub claim comment and target local coding agent inline, and confirm once to launch an isolated `clawhandoff` worktree session + post the ownership comment safely.
- **PR and session card.** See the agent's reply, current turn, verified PR state and next action together. Reading a saved reply and retrying Git verification use the existing turn. Continuing sends a new instruction on the same handoff. Follow-ups have no turn limit. A stopped or uncertain turn keeps its local record.
- **Consult Robo.** From an issue or PR card, choose a configured Robo chat, review the question and send it. Robo replies in Turkish. The card keeps the answer and sends follow-up questions to the same conversation. Consultation uses read-only investigation and keeps the primary coding session separate.
- **Work with Robo.** Select an open issue. Choose a saved Robo chat or paste the address of a newly opened Robo conversation and leave its tab open. Review the assignment, then start the task. Radar remembers the chat for follow-ups. The work card shows the files and diff verified against the pinned base, alongside the test commands and exit codes Robo reported. Review and approve the exact commit before pushing to your fork. Creating the draft PR requires a separate approval that shows its destination and content.
- **Reviewed publication.** Preview the candidate and publish the exact approved commit to your fork. A journal lets an interrupted first publication resume. An existing PR has its own fast-forward update action, bound to the local commit and the last observed remote head. A new PR stays in draft while mergeability is unknown or conflicting.
- **Archive and restore.** Archive a local job, Robo assignment or consultation from its card. The archive shows running jobs and jobs that need attention. It also includes cards hidden in earlier versions. Restoring a card keeps its original job and conversation.
- **Clean a work item.** Open the cleanup preview from a card or the archive to see the local files, estimated bytes, unpublished changes and retained shared data. Confirm the preview to remove the listed artifacts. Interrupted cleanup can be resumed from the archive. A small receipt records the outcome.
- **Operator-approved drafts.** Select an issue comment, PR comment or re-review request, check its destination, edit the text and confirm the preview. The HUD saves the GitHub receipt and checks for it after an ambiguous response. PR description proposals open for final editing in GitHub.
- **Color-coded System Tray icon & Dual Themes:** Dynamic GDI+ tray status dot (`#FF4D6D` red `P1`, `#10E88A` green `P2`, `#F59E0B` amber candidates, `#38BDF8` cyan idle), Dark Neon / Sticky Yellow themes, and live `en` / `tr` switching.

## Setup

1. Create `state/config.json`:
   ```json
   {
     "setup": { "ready": true },
     "viewerHandle": "<your-github-login>",
     "repositories": ["openclaw/openclaw"],
     "focusTopic": "",
     "watchedPaths": ["skills/", "src/templates/"],
     "watchedLabels": [],
     "watchedKeywords": [],
     "ignoredChecks": [],
     "watch": {
       "enabled": true,
       "repo": "openclaw/openclaw",
       "vetCandidates": true,
       "candidateLabel": "clawsweeper:queueable-fix",
       "priorityLabels": ["impact:auth-provider"],
       "priorityKeywords": ["subagent", "subagents", "sessions_spawn"]
     },
     "handoff": {
       "clawhandoffPath": "<path-to-clawhandoff>",
       "localRepoPath": "<path-to-local-repo-clone>",
       "defaultClaimComment": "I'm looking into this and working on a root-cause fix."
     }
   }
   ```
2. Build the `.NET` launcher and register shortcuts (`Win + R` `pr-radar`, Start Menu, optional Startup):
   ```powershell
   pwsh -NoProfile -File .\Install-Shortcuts.ps1
   ```
   *(Or launch directly: `pwsh -NoProfile -STA -File .\pr-radar-hud.ps1 -RefreshOnLaunch`)*

To remove shortcuts and `PATH` registration cleanly:

```powershell
pwsh -NoProfile -File .\Install-Shortcuts.ps1 -Uninstall
```
