---
'tenjin-cli': patch
---

When `tenjin pay` stops a call because a registry listing differs from the live terms, the warning now names the gap of the listed entry closest to those terms. Before, a listing with a Base entry at a lower price and a Solana entry gave "advertised network solana:…, live eip155:8453", although the Base entry differed only in its amount. Now it gives "live amount 65000 exceeds the advertised 15000".
