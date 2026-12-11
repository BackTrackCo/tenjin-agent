---
'tenjin-cli': patch
---

Tenjin's runtime now also writes an `eververb` launcher in `~/.local/bin` (`eververb.cmd` too on Windows), next to `tenjin`. It runs the same runtime, so `eververb` does what `tenjin` does. Each command is decided on its own: npm's `tenjin` or another program's file there no longer stops `eververb` from being written, and another program's `eververb` is never replaced. Install names such a file. `tenjin doctor` names a missing `eververb` launcher. When `~/.local/bin` is not on PATH, install and doctor give the line that adds it, also when npm's `tenjin` answers there. `tenjin uninstall` removes the `eververb` launcher it wrote and leaves one it did not write.
