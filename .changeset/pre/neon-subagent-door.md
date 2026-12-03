---
'tenjin-cli': patch
---

Add a Gemini 4 Neon subagent. Browse for “Neon” or “subagent” to find it. The parent starts a worker with `subagent({neon: {prompt}})` when you, or a skill you run, ask for it. Nothing turns it on or off. The Tenjin router names the provider of each job in one free lookup, and each model call is paid from your wallet to that provider within your limits, with no routing fee. When the last job that uses a payment channel ends, the rest of the channel returns to your wallet. `tenjin refund` asks again if that failed, and starts the channel's timed withdrawal where the provider does not answer. A revision past the job's ceiling asks you before it sends anything. A call that your spend limits stop ends the job at once, and the result says that nothing was sent, charged or reserved. While a Neon job runs, its row and its entry in the agent list name it by its own worker name, whether it started with `subagent({neon})` or after your approval.
