---
'tenjin-cli': patch
---

The install now says first that Tenjin pays from a balance you add, that your card is charged only when you add funds and that nothing renews. The default limits are described as ceilings on that balance, and a day's budget as starting at the first paid call. The funding question says you pay once.

`tenjin install --fund <usd>` sets the amount of the funding step, which then comes back also when the wallet already has a balance. A skill that has already asked what to add runs `tenjin install --yes --fund <usd>`. In a terminal, an install with `--yes` names the funding command in its `Next:` line.
