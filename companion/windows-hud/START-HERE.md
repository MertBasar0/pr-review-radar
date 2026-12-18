# PR Review Radar · Windows x64 · 2026.12.18.1

[Download the Windows ZIP](https://github.com/MertBasar0/pr-review-radar/releases/download/hud-v2026.12.18.1/Radar-HUD-2026.12.18.1-win-x64.zip) · [Release notes and SHA-256](https://github.com/MertBasar0/pr-review-radar/releases/tag/hud-v2026.12.18.1)

Track PRs, CI and reviews across your GitHub work. Connect a local assistant when you want to work on a case. The Windows app runs independently of the OpenClaw agent template.

## First launch

1. Install [Node.js 24 or newer](https://nodejs.org/en/download), [Git](https://git-scm.com/download/win), [GitHub CLI](https://cli.github.com/), [.NET 10 Desktop Runtime x64](https://dotnet.microsoft.com/en-us/download/dotnet/10.0) and [WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/). Skip components already installed.
2. In a new terminal, run `gh auth status`. If needed, sign in with `gh auth login --hostname github.com`.
3. Extract the **entire Windows ZIP** into a writable folder such as `%LOCALAPPDATA%\PR-Review-Radar`. Double-click **Start-Radar.cmd**. Use the Windows asset under Releases. The automatic GitHub source archives require a separate build.
4. Confirm the repository in `owner/name` format. Press Enter for `openclaw/openclaw`. Enter a local clone folder or press Enter again to skip it. The launcher reads your GitHub login via `gh` and creates `state/config.json` once. It never asks for a token.
5. Use **Refresh** to load current PRs. Choose EN or TR in the toolbar. The close button hides the HUD in the system tray. Reopen it with **Start-Radar.cmd** or exit from the tray menu.

## Local agents and automation

For local tasks, configure a matching clone in `handoff.localRepoPath`. Set `handoff.clawhandoffPath` to your Clawhandoff package folder and configure a worker for Clawhandoff tasks. For a fork, add the tracked source as a Git remote. The standard launcher disables Robo.

**Automation starts off.** Turning on the pilot authorizes it to claim eligible issues, run the configured worker, push to a fork and open PRs without further prompts. Inspect your GitHub account, push remote and agent configuration first. The pilot does not independently certify that a test suite passed.

## Updating or removing the HUD

Exit from the tray and back up the **state** folder before upgrading. Extract the updated files into the same folder, keeping your existing state. Run **Start-Radar.cmd** again. To remove a portable install, exit first and save any needed worktrees and state before removing the folder. If you registered optional shortcuts, run `./Install-Shortcuts.ps1 -Uninstall` in PowerShell before removal.
