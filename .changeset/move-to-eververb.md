---
'tenjin-cli': minor
---

Tenjin is now EverVerb. This is the last `tenjin-cli` release: it moves each install to EverVerb once, by itself, from the daily background update or the next command in a terminal. It installs `eververb` after checking its npm provenance and runs `eververb install`, which sets up EverVerb for every agent and project Tenjin was set up for and removes Tenjin. EverVerb keeps `~/.tenjin`, so the wallet, settings and connected accounts stay. A failure keeps Tenjin working, shows in `tenjin doctor`, and is tried again a day later. With `update.mode nudge` it moves only when you run `tenjin update`. With `update.mode off`, without Tenjin's runtime, or with no agent set up, it does not move, and `tenjin doctor` says why. Tenjin's self-update also accepts `tenjin-cli` releases built by the same release workflow from the repository's new name, `BackTrackCo/eververb-cli`.
