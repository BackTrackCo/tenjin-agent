---
'tenjin-cli': minor
---

Tenjin is now EverVerb, and this is the last `tenjin-cli` release. It moves each install to EverVerb by itself: once an `eververb` release is a day old and npm's provenance shows EverVerb's release workflow built it, it runs `eververb install`, which sets EverVerb up for the same agents and keeps your wallet and settings in `~/.tenjin`. With `update.mode nudge` it moves only when you run `tenjin update`, and with `off` it never moves.
