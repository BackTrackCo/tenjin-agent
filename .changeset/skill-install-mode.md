---
'tenjin-cli': patch
---

The install now says first that Tenjin pays from a balance you add, that your card is charged only when you add funds and that nothing renews. The default limits are described as ceilings on that balance, and a day's budget as starting at the first paid call. The funding question says you pay once.

A skill that has already asked what to add can run `tenjin install --for-skill <name> --fund <usd>`. That install asks no spending question, keeps the default limits and shows none, passes on the Terms and Privacy line and the routing fee sentence, and hands back the funding step for the chosen amount, also when the wallet already has a balance.
