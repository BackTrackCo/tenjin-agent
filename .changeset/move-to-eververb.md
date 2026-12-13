---
'tenjin-cli': minor
---

Tenjin is now EverVerb. This is the last `tenjin-cli` release: it moves each install to EverVerb once, by itself. It refunds the model channels' deposits first (the routing tool lane's deposit carries over), copies `~/.tenjin` to `~/.eververb` and the keychain entries to EverVerb's, installs EverVerb's runtime after checking its npm provenance, and runs EverVerb's own install for every host and project Tenjin was set up for. Only after EverVerb's doctor passes does it remove Tenjin's plugin, hooks and launcher, and rename the router's tool names in your agent definitions and permission rules. Tenjin's data, wallet and runtime stay as the backup. Any failure undoes what that attempt made, keeps Tenjin working, and shows the reason in `tenjin doctor`; it tries again a day later. With `update.mode off`, or a data folder of its own, it does not move, and `tenjin doctor` says what to do.
