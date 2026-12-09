# Subagents

Claude Code and Codex run new subagent assignments through their native tools. Subagents share the wallet and spending limits for routed tool calls.

## Gemini 4 Neon

- **What it is.** A Claude Code subagent that runs on Gemini 4 Neon. It starts only when you, or a skill you run, ask for it. Tenjin never offers it and never routes to it on its own.
- **No setting.** There is nothing to turn on or off. A subagent setting that an earlier version saved does not start it, stop it or change it.
- **Who sees what.** The model provider Tenjin looks up for the job receives the prompt the parent writes, the `CLAUDE.md` files its agent type loads (none for `Explore`) and anything the worker reads with its tools, except your wallet and job-secret values. Each provider handles what it receives under its own terms. Tenjin's router receives none of it and charges no routing fee. The worker has no web search. Each job's provider is on record in `tenjin payments`, which lists who each call paid.
- **Cost.** Each model call is one payment from your wallet to that provider, at the price the Tenjin router lists for the service, within your per-call limit ($1 by default), your daily budget and the job's ceiling. A job costs up to your per-call limit, as it stands at each call, unless you approve more. A turn asks for as much output as these limits allow, thinking included, and is cut down to the lowest of them:
  - the model's own limit, 65,536 tokens per response;
  - the seller's payment window: the seller takes a call's payment only after its reply ends, and a deposit authorization is valid for 330 seconds (331 the day before). One live turn wrote 27,000 tokens in 345 seconds and ran past it, so its deposit was not taken. Only a turn that carries a deposit is held by the window: a later live turn of 27,000 tokens, paid from money already in the channel, was charged at its usage. So, as a stop-gap, a turn asks for at most 21,000 tokens, which ends inside the window at 70 tokens a second, until a live call proves that a longer turn paid from the channel is paid for;
  - the job's ceiling, your per-call limit and your daily budget.

  Each call streams its reply. Tenjin ends a call when 160 seconds pass with no data from the seller, before the reply starts or after it stops partway. A reply that keeps coming runs to its end, and is charged at its usage by the seller's listed prices. That rule matched the seller's own figure on every call checked, and a mismatch shows when the channel is refunded. A call cut partway keeps what it had written in a file beside the job, and a call that fails after you paid is not repeated. A reply that still ends after the payment window closed is not passed on, because the seller could not take its payment. Its text is kept in `model-jobs/<job>.neon-partial-<n>.txt` in the Tenjin data folder, and the job's end names the full path of that file. The call is counted as not charged only where the chain shows the deposit unused and the channel held nothing else. Otherwise it stays counted until the day's window rolls. In auto mode, the worker's own classifier requests, not its turns, go to Gemini 4 Hydrogen, a cheaper model of the same provider and channel, where the Tenjin router lists it; where it does not, they run on Gemini 4 Neon as its turns do.

- **The payment channel.** The provider takes payment through a channel. A deposit puts $0.25 into it at a time, as the routing channel does. It puts in more only when one turn needs more, up to your per-call limit (or what you approved for that turn), inside the job's ceiling and your daily budget. It also meets the provider's own least deposit ($0.01 on 2026-12-09). So a long turn can leave more of your money in the channel while a job runs. When the last Neon job that uses the channel ends, Tenjin asks for what is left and it returns to your wallet. A job that ends while another one still runs on the same channel leaves it to that one. If that fails, `tenjin refund` asks again, and where the provider does not answer it starts the channel's timed withdrawal on chain, which costs a little gas and waits at least 900 seconds.

### Start a worker

Ask your agent to use a Neon subagent for the job, or find it with `request({browse: "Neon"})` or `request({browse: "subagent"})`. The agent calls the `subagent` tool with a `neon` assignment: a `prompt`, an optional `description`, an optional `subagent_type` and an optional `effort` (`none`, `minimal`, `low`, `medium` or `high`, `low` when none is given). There is no offer to accept and no routing: the call starts the worker, and the Tenjin router is asked once, free, which provider serves the job. If that lookup fails, the job fails and nothing is sent or paid.

A revision goes back to the same writer through its `worker_handle`, with its history. The writer starts at once, but its text comes back like a background agent's: the host delivers it when the parent's turn ends, not during it. The parent should send the revision and end its turn, not wait or poll. If the job's ceiling has no room for another call, the answer is `needs_approval` with what one more ceiling would cost, and nothing is sent until you approve it. A first draft that your per-call limit or your day's budget cannot carry is asked about the same way before anything is sent. The CLI sends your draft once without payment to get its price. It signs and pays only after the price passes your limits.

The worker is a normal Claude Code subagent of the type the call names: the same tools, `CLAUDE.md` files, sandbox, permission mode, result and `SendMessage` follow-ups as a native subagent of that type. It is not available on native Windows.

### What Tenjin keeps

Each job leaves a record next to the job store (`model-jobs/<id>.neon.json`): the task class (`writing`), each call's tokens, `max_tokens`, quoted and settled amounts, and the job's wall time. A second record, `neon-channels.json`, keeps the provider terms each channel was paid under, so a refund reaches the same channel. Both stay on your machine.

On Linux and macOS the worker loads your global Claude Code configuration in `~/.claude` and can read your session transcripts, prompt history and settings files there. What it reads can reach the provider.

It can also read the files of your personal skills and installed plugins (`~/.claude/skills` and `~/.claude/plugins/cache`), also a skill that is a link to a folder elsewhere, as `npx skills add` installs one from `~/.agents/skills/<skill>`, so it can run a skill's own script, such as `node ~/.claude/skills/<skill>/scripts/<script>.mjs`. In auto mode the classifier still judges that command, and in default mode you are asked. Only the folder a link leads to opens, never the folder that holds it. A link stays closed when it leads to a file, to a protected path or a folder that holds one (such as `~/.ssh` or the Tenjin data folder), or to a folder too wide: the root of the disk or a folder directly in it (such as `/opt`), your home folder or a folder above it, or a folder that holds your Claude config folder or the worker's working directory. The worker cannot change these files.

It reads the parent session's own temp folder under `/tmp/claude-<uid>`, its scratchpad and its commands' output included, and writes in that scratchpad, as a native subagent of the session does, so the parent can hand it a file there or ask for one back. Other sessions' temp files stay closed to it, also through a link. What it reads in these folders can reach the provider too.

## Existing Tenjin workers

In the Claude Code session that owns a Tenjin worker, pass its job ID as `cancel` to the `subagent` tool to stop it. Pass the ID as `offer_id` to retrieve its stored result after it finishes. Retrieving a result starts no worker and costs nothing.

[Worker refund status](./router-reference.md#worker-refunds)
