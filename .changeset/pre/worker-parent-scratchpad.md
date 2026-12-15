---
'tenjin-cli': patch
---

A Tenjin worker (a Gemini 4 Neon job, or a follow-up of an earlier DeepSeek worker) can now read the parent session's own temp folder and write in its scratchpad, as a native subagent of that session can, so a parent can hand it a file there or ask for one back. Other sessions' temp files stay closed. In auto mode a worker can also run a skill's or a plugin's own script (`node ~/.claude/skills/<skill>/scripts/<script>.mjs`), and the classifier still judges that command. A linked skill, as `npx skills add` installs one, works the same way: the folder its link leads to is open to the worker, never a protected or too wide one.
