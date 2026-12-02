---
'tenjin-cli': patch
---

The install now says first that Tenjin pays from a balance you add, that your card is charged only when you add funds and that nothing renews. The default limits are described as ceilings on that balance, and a day's budget as starting at the first paid call. The funding question says you pay once.

`tenjin install --fund <usd>` sets the amount of the funding step, which then comes back also when the wallet already has a balance. It answers no question and writes no limit, and the spend question's answers keep it. A caller with the person's limits passes them too, as in `tenjin install --max-auto-spend 1 --session-budget 5 --fund 5`. In a terminal, an install with `--yes` names the funding command in its `Next:` line.
