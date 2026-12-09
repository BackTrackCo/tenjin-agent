---
'tenjin-cli': patch
---

Long Neon writing calls no longer fail after about two minutes: each call now streams its reply, so a turn can write up to 21,000 tokens, a stop-gap that keeps it inside the seller's payment window, within what the channel and your budget allow. A reply that still ends after that window is not passed on, its text is kept beside the job, and it is counted as not charged only where the chain shows its deposit unused and the channel held nothing else. A call ends when 160 seconds pass with no data from the seller, and a call cut partway keeps what it had written beside the job. A subagent channel refund whose local record missed a deposit is now signed against the balance the chain shows, so the stuck remainder comes back, and `tenjin status` and `tenjin balance` show what each waiting refund still holds and why it waits.
