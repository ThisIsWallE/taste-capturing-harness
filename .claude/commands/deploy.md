---
description: Commit, push to main and wait for the Vercel production deploy
disable-model-invocation: true
allowed-tools: Bash(scripts/ship-main.sh:*)
---
Changes to ship:
!`git status --short`
!`git diff --stat HEAD`

If there are changes, write one commit message (one line, in the style of `git log --oneline -5` below) from the file list above. Do not read the diff or any files. Then run, once:

`scripts/ship-main.sh "<message>"` (with no changes: `scripts/ship-main.sh`)

Reply with the script's last line only. If it fails, show its output and stop.

Recent commits:
!`git log --oneline -5`
