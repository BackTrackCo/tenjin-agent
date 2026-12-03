---
'tenjin-cli': patch
---

The install now says first that Tenjin pays from a balance you add, that your card is charged only when you add funds and that nothing renews. The default limits are described as ceilings on that balance, and a day's budget as starting at the first paid call. The funding question says you pay once.

`tenjin install --fund <usd>` sets the amount of the funding step, which then comes back also when the wallet already has a balance. It answers no question and writes no limit. With the person's answer to the spend question, pass it too: `tenjin install --yes --fund 5` for the default limits, or `tenjin install --max-auto-spend 0.50 --session-budget 10 --fund 5` for their own. With `tenjin install --fund 5` alone, the spend question comes first, and its answers keep `--fund`. In a terminal, an install with `--yes` names the funding command in its `Next:` line.
