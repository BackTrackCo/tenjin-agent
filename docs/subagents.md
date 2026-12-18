# Subagents

Claude Code and Codex run new subagent assignments through their native tools. Subagents share the wallet and spending limits for routed tool calls.

## Gemini 4 Neon

- **What it is.** A Claude Code subagent that runs on Gemini 4 Neon. It starts only when you, or a skill you run, ask for it. EverVerb never offers it and never routes to it on its own.
- **No setting.** There is nothing to turn on or off. A subagent setting that an earlier version saved does not start it, stop it or change it.
- **Who sees what.** The model provider EverVerb looks up for the job receives the prompt the parent writes, the `CLAUDE.md` files its agent type loads (none for `Explore`) and anything the worker reads with its tools, except your wallet and job-secret values. Each provider handles what it receives under its own terms. EverVerb's router receives none of it and charges no routing fee. The worker has no web search. Each job's provider is on record in `eververb payments`, which lists who each call paid. In auto mode, the worker's own classifier requests (not its turns) go to Gemini 4 Hydrogen, a cheaper model from the same provider and channel, where the EverVerb router lists it; otherwise they run on Gemini 4 Neon.
- **Cost.** Each model call is one payment from your wallet to that provider, at the price the EverVerb router lists, within your per-call limit ($1 by default), your daily budget and the job's ceiling. A job costs up to your per-call limit, as it stands at each call, unless you approve more. A reply is charged at its usage by the seller's listed prices; any difference from the seller's own figure shows when the channel is refunded. A turn asks for as much output as these limits allow, thinking included, and is capped at:
  - the model's own limit, 65,536 tokens per response;
  - 21,000 tokens for a turn that carries its own deposit, so that it ends inside the seller's payment window. A longer turn is paid from money already in the channel. Where the channel holds too little, a small call puts the deposit in first, costing about $0.001 and 7 to 12 seconds once per channel; its reply is not passed on. If the worker's permission mode or workspace changes while that small call runs, the long turn is neither sent nor paid, and what is left in the channel comes back with the refund when the job ends ([details](./subagents-internals.md#neon-turns-and-the-payment-window));
  - the job's ceiling, your per-call limit and your daily budget.

  Each reply opens to the worker before anything is sent to the seller and gets a keep-alive every 15 seconds, so Claude Code does not give up on a long turn and send it again. The worker gets the reply whole, once it has ended and its payment checks have passed, so its transcript shows nothing of it until then and no text of the seller's reaches it early. Its Claude Code waits 20 minutes for the next event, longer than the longest turn. A request that is the same as one still running joins that call and is not paid twice, also when Claude Code sends it again without a stream.

  EverVerb ends a call after 160 seconds with no data from the seller; a reply that keeps coming runs to its end. A call that fails after you paid is not repeated. A call cut partway gives the worker none of its text and ends the job. The job's end names the cause, for example the provider's error, and, when any text arrived, the full path of the file that keeps it: `model-jobs/<job>.neon-partial-<n>.txt` in the EverVerb data folder. Its charge is unknown, so it stays counted: `eververb payments reconcile` releases a deposit the chain shows unused after its expiry, and the payment channel below covers the rest. A reply that ends after the payment window closed is not passed on either, because the seller could not take its payment; its text is kept the same way. That call counts as not charged only where the chain shows its deposit unused and the channel held nothing else; otherwise it stays counted until the day's window rolls. A paid reply that the worker did not get, because its request had closed first, is named in the job's `spend` under `undelivered`.

- **The payment channel.** The provider takes payment through a channel. A deposit puts $0.25 into it at a time, as the routing channel does, and at least the provider's own minimum, which EverVerb reads from the provider's price on each call ($0.01 in December 2026). It puts in more only when one turn needs more, up to your per-call limit (or what you approved for that turn), inside the job's ceiling and your daily budget, so a long turn can leave more of your money in the channel while a job runs. When the last Neon job on the channel ends, EverVerb asks for what is left and it returns to your wallet. If that fails, `eververb refund` asks again; where the provider does not answer, it starts the channel's timed withdrawal on chain, which costs a little gas and takes at least 900 seconds. A call whose charge was never known stays counted at the provider's ceiling for it. Once its channel is retired, fully refunded and the chain shows nothing more can be claimed, `eververb refund` gives that count back if the provider claimed nothing for the call.

### Start a worker

Ask your agent to use a Neon subagent for the job, or find it with `request({browse: "Neon"})` or `request({browse: "subagent"})`. The agent calls the `subagent` tool with a `neon` assignment: a `prompt`, an optional `description`, an optional `subagent_type` and an optional `effort` (`none`, `minimal`, `low`, `medium` or `high`; `low` by default). There is no offer to accept and no routing: the call starts the worker, and the EverVerb router is asked once, free, which provider serves the job. If that lookup fails, the job fails and nothing is sent or paid.

A revision goes back to the same writer through its `worker_handle`, with its history. Its text comes back like a background agent's: the host delivers it when the parent's turn ends. The parent should send the revision and end its turn, not wait or poll.

If the job's ceiling has no room for another call, the answer is `needs_approval` with what one more ceiling would cost, and nothing is sent until you approve it. In the middle of a job, the answer also says that the worker ran, what its earlier calls count, and what it had done so far (`partial`). A first draft that your per-call limit or daily budget cannot carry is asked about the same way. The CLI sends the draft once without payment to get its price, and signs and pays only after the price passes your limits.

The worker is a normal Claude Code subagent of the type the call names: the same tools, `CLAUDE.md` files, sandbox, permission mode, result and `SendMessage` follow-ups as a native subagent of that type. It is not available on native Windows.

While a reply is written, the worker's progress row, the status line of its viewer and `subagent_activity` show what the call does: `Thinking…` while the model reasons (never its reasoning), the end of the last line of text it writes, or `Write(…)` while it writes a tool call, and the token count moves with the reply's output. That text is masked as a finished row is, and its last characters wait until more text comes, so a masked value is never shown in part. The display changes at most twice a second, and `subagent_activity` gives at most the last 512 bytes of the text, under `live`. The viewer's transcript writes each reply once it ends, and a Neon worker gets its reply only then.

### What EverVerb keeps

Each job leaves a record next to the job store (`model-jobs/<id>.neon.json`): the task class (`writing`), each call's tokens, `max_tokens`, quoted and settled amounts, and the job's wall time. A second record, `neon-channels.json`, keeps the provider terms each channel was paid under, so a refund reaches the same channel. Both stay on your machine.

### What the worker can read

Everything the worker reads can reach the provider. On Linux and macOS it can read:

- your global Claude Code configuration in `~/.claude`, including session transcripts, prompt history and settings files;
- your personal skills and installed plugins (`~/.claude/skills` and `~/.claude/plugins/cache`), including the folder a linked skill points to, such as one `npx skills add` installed from `~/.agents/skills/<skill>`. It can run a skill's own script; in auto mode the classifier still judges that command, and in default mode you are asked. It cannot change these files;
- the parent session's temp folder under `/tmp/claude-<uid>`, including its scratchpad and its commands' output. Like a native subagent of the session, it writes in that scratchpad, so the parent can hand it a file there or ask for one back.

Protected paths such as `~/.ssh` and the EverVerb data folder stay closed, also through a link, and so do other sessions' temp files. [The exact rules →](./subagents-internals.md#a-jobs-folders-on-disk)

## Existing EverVerb workers

In the Claude Code session that owns an EverVerb worker, pass its job ID as `cancel` to the `subagent` tool to stop it. Pass the ID as `offer_id` to retrieve its stored result after it finishes. Retrieving a result starts no worker and costs nothing.

[Worker refund status](./router-reference.md#worker-refunds)
