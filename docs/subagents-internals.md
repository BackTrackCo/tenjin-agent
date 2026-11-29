# Subagent runtime internals

The Claude Code plugin leaves new assignments to the host. The MCP server still handles cancellation and stored results for records owned by the session. Follow-ups addressed to a Tenjin worker stay in the plugin and CLI. They never go to a native tool.

## Worker progress

The plugin's progress viewer requires both a plugin state entry for the job and a matching CLI job record owned by the session. The viewer's activity read is reserved for the plugin. The CLI holds live activity in memory and removes its local display file when the job ends.

## A job's folders on disk

- **Where.** In the system temp folder, `tenjin-worker-settings-*` (the worker's settings file, which holds the job's bridge token and GitHub token, mode 0600 in a 0700 folder) and `tenjin-worker-*` (gh config, caches, run logs and a gitconfig; on Windows also `tenjin-worker-cancel-*`, its launcher's stop file). Under `/tmp`, `tenjin-job-*` (the job's commands' output and its scratchpad).
- **Closed to other jobs.** On macOS and Linux (nothing is denied on Windows), every job's temp folder (`/tmp/tenjin-job-*`) and every folder Tenjin makes for a job in the system temp folder (`tenjin-worker-*`: the GitHub folder and the settings file's folder) are denied to the sandbox, by each spelling of those folders, and the job's own temp and GitHub folders are opened again by `allowRead`, which wins over `denyRead` in Claude Code's sandbox while deeper denies inside them still hold. Another job's temp folder holds its commands' output files and what its worker wrote there, as written, and its settings file its bridge token and GitHub token. The file tools refuse those folders already, as folders outside the working directories; a Read deny on the pattern would close the job's own folder too.
- **Removed.** By the job, once its child has closed, whichever way it ends: done, a worker error, a cancel, the session's end, `/clear`, or a start that never ran. A delete that fails is tried again, then left; it never changes the job's result, and one job never removes another's folder.
- **Marked.** Each folder holds `tenjin-owner.json`: the process that made it and when that process started. The owner touches it every 30 seconds while it runs.
- **Swept.** When `tenjin mcp` starts, it removes the folders a crash or a kill left. A folder goes only when its marker has not been touched for 2 hours and its process is gone: a live pid always counts as a live owner, whatever start time a clock step makes `ps` print. The marker is read only as a small regular file, never through a link. Any doubt keeps the folder, which keeps a job of another Claude Code session on the machine safe. A folder with no marker (an older build made it) goes only when it has not changed for 2 hours and no process names it in its command line or environment.

## Inference channels and their lock

- Each worker run has its own inference channel for the wallet, and its model calls take turns on that channel alone. A call's payment is signed from the channel's charged total, which the router's answer to the call before it settles, so the next voucher on the channel cannot be signed before the previous call's answer.
- No worker waits for another worker's call: two workers, in one batch or in two sessions, run inference at the same time.
- When the run ends, Tenjin closes its channel and returns the unused USDC to the funding wallet. The refund journal and its recovery keep that work separate from the run's result.
- `tenjin wallet reclaim-subagent-credit` refunds, once, the credit that early dev builds parked in two shared inference channels (`modelCredit` in `tenjin balance --json`). It reuses the run-channel refund and can go, with `modelCredit`, when no machine holds such a channel.
- Tenjin's own locks end with the process that holds them, so nothing is ever taken over from a live one: on macOS and Windows the lock is an exclusive open of a `.held` file that the system drops when its process ends, and on Linux it is an exclusive `node:sqlite` transaction on the same file, which the kernel drops the same way, across container restarts too. On Linux the lock files (one empty file per job) are never deleted, because a deleted lock file can be locked by one process while another locks its replacement. One data folder is for one operating system: a macOS host and a Linux container that share one mounted data folder do not exclude each other. Worker startup on Linux therefore requires Node 22.13 or later. Tenjin's runtime uses Node 24.
