# PR Review Radar

Triage GitHub pull requests into four queues: blockers, ready to land, reviews waiting on you, and overlapping work. The optional Windows HUD puts CI, merge conflicts, assistant replies and the next action on one screen. Follow a case across Claude Code and Codex sessions, or use the template on its own.

Install the agent template with `openclaw templates add @mertbasar0/pr-review-radar`. Ask for a demo to try the bundled sample data. Scheduled sweeps start disabled.

## Optional Windows HUD

**Focus Stage** keeps the PR, the latest assistant reply and one suggested action together. A conflict can lead to a fix request for the current assistant. When fork CI needs permission, the HUD prepares a note to copy for a maintainer. Switch between compact and wide views, English and Turkish, five themes and color-blind or high-contrast palettes.

[Download the Windows x64 ZIP](https://github.com/MertBasar0/pr-review-radar/releases/download/hud-v2026.12.18.1/Radar-HUD-2026.12.18.1-win-x64.zip) · [Setup guide](https://github.com/MertBasar0/pr-review-radar/blob/main/companion/windows-hud/START-HERE.md) · [Release notes and checksum](https://github.com/MertBasar0/pr-review-radar/releases/tag/hud-v2026.12.18.1)

Extract the ZIP and open `Start-Radar.cmd` to configure the companion. The template works independently and does not install or start the HUD. The desktop pilot is off by default. Enabling it authorizes automatic issue claims, agent tasks, fork pushes and PR creation without further prompts. This setting applies only to the desktop app.

### English screenshots

These screenshots use sample pull requests and assistant replies.

[Merge conflict and Claude Code handoff · Atlas Graphite](https://raw.githubusercontent.com/MertBasar0/pr-review-radar/main/companion/windows-hud/screenshots/2026.12.18.1/conflict.png)

![A merge conflict with a suggested fix and a Resolve conflict action](https://raw.githubusercontent.com/MertBasar0/pr-review-radar/main/companion/windows-hud/screenshots/2026.12.18.1/conflict.png)

[CI approval request and Codex test summary · Atlas](https://raw.githubusercontent.com/MertBasar0/pr-review-radar/main/companion/windows-hud/screenshots/2026.12.18.1/approval.png)

![Three workflows need approval and the HUD offers a ready-to-copy note](https://raw.githubusercontent.com/MertBasar0/pr-review-radar/main/companion/windows-hud/screenshots/2026.12.18.1/approval.png)
