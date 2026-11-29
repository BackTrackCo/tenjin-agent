---
'tenjin-cli': patch
---

Setup no longer asks about subagents. The `tenjin install --subagents` option, the `tenjin config subagents` command and the Subagents row in `tenjin status` are gone. New Agent and Task assignments run natively. Existing subagent settings stay in your config file and have no effect.

When you retrieve a cancelled or interrupted worker job from an earlier release, an invocation with an unresolved receipt remains reserved at its full quote. Worker refund recovery still runs separately. [Subagent guide for 0.1.0-alpha.35](https://github.com/BackTrackCo/tenjin-agent/blob/v0.1.0-alpha.35/docs/subagents.md)
