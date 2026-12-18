# CLI and MCP reference

Use [setup and permissions](./agent-permissions.md) for first use. This page describes the CLI contracts that matter when integrating, diagnosing or paying through Tenjin. The server's [API reference](https://tenjin.sh/llms-full.txt) describes HTTP requests; a returned tool spec is the authority for that tool's inputs. Contributors: wire formats and other internals are in [router internals](./router-internals.md).

## Find the right section

- [Request tool](#request-tool): browse, inspect and execute.
- [Your settings](#your-settings): prefer, only, block, reset, speed and automatic use.
- [Your own accounts](#your-own-accounts): connect, disconnect, status and usage.
- [Routing fees and accounting](#routing-fees-and-accounting): limits, deposits and approval.
- [Direct payments](#direct-payments): pay a specific endpoint with consent.
- [Jobs, files and records](#jobs-files-and-records): polling and saved results.
- [Host integration](#host-integration): Claude Code and Codex differences.
- [Runtime and wallet storage](#runtime-and-wallet-storage): installation and updates.
- [Worker refunds](#worker-refunds): money a subagent channel returns.

## Request tool

Claude Code exposes `mcp__plugin_tenjin_router__request`; Codex exposes `mcp__router__request`. Agents may follow automatic offers or inspect and choose tools themselves. Both routes share the same execution checks; a suggestion is not permission to pay.

| Form                                | Result                                                                                                                                                                | Charging                                                                                            |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `{browse: "<need>"}`                | Matching catalog rows; `""` lists available rows by kind.                                                                                                             | Free discovery; sends the need text.                                                                |
| `{operation: "<id>"}`               | The operation's input fields and price.                                                                                                                               | Free. Sends the task id.                                                                            |
| `{id}`                              | A locally kept offer or choice set.                                                                                                                                   | Nothing sent to a provider or paid.                                                                 |
| `{operation, input}`, `{id, input}` | Get a run, check the input against the service's own spec, and pay the fee and the service under one quote. The result is the service's own. Every call is a new run. | The routing fee when the run is routed, then the provider, under one quote and the spending policy. |
| `{query}`                           | Ask the router for an offer of operations for one concrete task. A bound input starts a run.                                                                          | Free. A run is charged as a run.                                                                    |
| `{query, id}`                       | Bind the query to an offer that asked for it.                                                                                                                         | Follow the offer's terms; this is a routing form.                                                   |
| `{id, choice, input}`               | Run one comparison option, or `choice: "all"`.                                                                                                                        | Each selected provider is paid once, within the whole call's approved total.                        |
| `{id, input, count}`                | Run 2–5 takes, where that spec supports them.                                                                                                                         | Each take is a separate provider payment; the total meets the limits before signing.                |
| `{job}`                             | Resume/check a previously submitted job.                                                                                                                              | No repeat submission or new payment for polling.                                                    |
| `{source[, tool, input]}`           | A connected account's own tools, or one run there.                                                                                                                    | Free listing; a run is billed to that account's own plan, never the balance.                        |

A free catalog row describes its provider price, not every selection route. For selected Context7 docs, inspection returns a `{tool, query}` call that needs no wallet, routing fee or provider payment. Follow the form a response gives rather than inventing one. Do not retry a refused free or paid call through another payment path.

A spec holds the real input schema, pinned fields and how the request is built. The CLI applies the pins, validates the input and refuses unsupported schemas before it contacts a service. If the service's fields changed since the read, the call stops with the new fields, the fee paid and nothing sent to the service. Missing or invalid fields return the problems and the spec, so the agent can fix them without paying for a guess. A cached spec can expire; inspect the tool again or follow the recovery instruction.

The live payment challenge must match the spec's recipient, asset and network and stay below its price ceiling; a higher price is refused before signing. Without a spec, the older query-bound contract checks only the quoted price and does not bind the endpoint and payee. Provider responses are untrusted data. A 2xx that fails the spec's success rule comes back as `unverified`, with the caveat and body; payment may already have happened.

If a spec declares output fields, the inline result holds those fields and `fullResultPath` names the full saved response. Media is saved only when the spec declares media. A result file is evidence of delivery, not of settled payment.

## Your settings

`tenjin config` operations change what Tenjin offers and picks on its own. `tenjin config --help` lists them, and each operation's `--help` shows its flags and examples. Settings are saved in `config.json` in the Tenjin data folder (`~/.tenjin` by default), on this machine only, and are not synced. Showing, unblocking, resetting, `speed` and pausing (`tenjin config set router.enabled false`) work offline.

### Names

A rule names a task, category, provider, seller, service or account by its label or its id ("Exa" or `exa`). `tenjin config names [word] [--kind <kind>]` lists every name a rule can use, by kind, with the id to type after its flag; accounts connected on this machine are marked `connected`. The word matches loosely, ignoring case, spaces, hyphens and a typo. `--kind` keeps one kind (`task`, `category`, `provider`, `seller`, `service` or `account`). When the router cannot be reached, the command answers from the last list it read.

An operation writes a name only when it matches exactly one target (`fire crawl` is `firecrawl`). An ambiguous name lists its candidates, and an unknown one names the right flag ("images is a category: use --category images") or the closest names; neither writes anything. Unblock and reset match saved rules the same way, offline.

### Operations

Each write answers with the changed rule, its scope, what is now in effect and the command that undoes it. The rules hold for picks Tenjin runs automatically too.

- **`prefer --task <t> | --category <c> --provider|--service|--source`** saves an ordered preference for that scope. `--source` alone (or `--global`) orders your accounts everywhere, after any task or category preference. Repeating it replaces that scope's list and leaves every other rule alone. A preference never forbids anything: other allowed services stay available when a preferred one cannot serve the request, so use `only` to forbid them. "Use my fal account for images" and "only use my account for images" both save `prefer --category images --source fal`.
- **`only --task <t> --provider|--seller|--service`** limits who Tenjin picks on its own for that task; **`only --global --category|--task`** limits which tasks it offers tools for at all. A category rule also covers services added to it later. Repeating it replaces the set for that scope and dimension and leaves every other rule alone. When nothing allowed fits, Tenjin offers nothing on its own. There is no `only` for accounts: use a preference.
- **`block` / `unblock`** stops Tenjin offering a target on its own, or removes only the named blocks. A provider block also covers reviewed reseller routes through that provider, and Tenjin leaves out a service whose provider it cannot confirm. A block always wins: a preference or `only` rule it leaves unusable stays saved and shows as inactive. `block --source tenjin` stops Tenjin offering any of its own tools on its own, free ones too; jobs no connected account can do go back to the agent's own tools.
- **`reset`** removes exactly the named rule. `--preference` removes a task's or category's preference, the account-wide one (`--global`), or one account from it (`--source`). `--restriction` removes the `only` rules for a task or `--global`, or one dimension of them (`--dimension` `capability`, `provider`, `seller` or `service`). `--capabilities` removes the global task and category limit. `--all` removes every saved routing rule, including blocks and rules this build cannot read; other resets keep blocks. Spending limits, automatic use and your accounts always stay.
- **`speed on|off`.** `off` (the default): Tenjin offers a paid tool only when the agent's own tools cannot do the job as well. `on`: it also offers paid tools measured as accurate as the agent's own and clearly faster, and names the kinds of job this covers. They cost more, and the limits still apply. It never changes which service is picked.
- **`replacement on --provider <p>|--all-providers`, `replacement off`** is "Run Tenjin's picks automatically", off by default. With it on, in Claude Code with the Tenjin plugin, Tenjin's pick runs in place of the main agent's web search or page fetch, within the limits, instead of being offered first; a pick on a connected account runs this way too, billed to that account's plan. Each such run is a charge the user is not asked about separately: its message names the service, its price and the search or fetch it answered, and the paid ledger marks it `via: "swap"`. A call over the limits is offered as usual. Codex and other agents keep getting ordinary offers. `off` keeps the saved providers. It never changes what is allowed or which service is picked first.
- **`fallback on|off --source <account>`** sets whether Tenjin's own tool runs when that account refuses a call. See [your own accounts](#your-own-accounts).

The rules and automatic use are personal settings in the global config: `config set` cannot write them and a project file cannot carry them. They govern what Tenjin picks for hook offers and for queries sent to the request tool. A tool the agent asks for by name (`{browse}`, `{tool}`, `{tool, query}`, a spec by its id) runs whatever they say; when they leave nothing to pick, the answer is the ordinary `native` one, with nothing said about them.

Every routing call carries the saved rules, and the file is reread on every call, so a change needs no restart. Before any call runs, the CLI checks that its offer was decided under the rules saved now. If they changed, or the router's answer does not confirm them while any rule is saved, the call is refused before any provider request, signature or credential use, and the agent asks again. Rules this build cannot read refuse every call until `tenjin config reset --all`.

### Values

`tenjin config get <key>` prints one value as Tenjin uses it, defaults and environment overrides included. `tenjin config set <key> <value>` writes one, checked against its key; spend keys take decimal USD. `set --project` writes a router key into the project's committed `.tenjin/config.json`, and `--project --local` into `.tenjin/config.local.json`, which is yours alone. `tenjin config --all` prints every key with its value, its source and what it does.

| Key              | Means                                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxAutoSpend`   | The most automatic router spending per call: $1.00 by default. Any non-negative USD amount with up to 6 decimal places; `0` blocks positive automatic payments.                                              |
| `sessionBudget`  | The daily budget shared across chats, $5 by default. `0` blocks automatic spending; `none` removes the ceiling.                                                                                              |
| `sendMaxAmount`  | The cap on each `tenjin wallet send`. Unset, send refuses until you set one; only an explicit `none` allows uncapped sends.                                                                                  |
| `router.enabled` | `false` pauses Tenjin: every router hook stops. The request tool still works.                                                                                                                                |
| `router.improve` | "Help improve routing", off by default. `true` lets Tenjin keep the secret-masked text of the turns the router sees, to grade its offers; `false` turns it off and deletes what was kept. Never `--project`. |

## Your own accounts

| Command                                                              | Does                                                                                                                                                                                                  |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tenjin connect <name\|url> [--paste\|--from-env VAR] [--no-prefer]` | Signs in to an account the router lists as connectable, or to an MCP server by its https address, lists its tools for free and saves it. Adds it to the account-wide preference unless `--no-prefer`. |
| `tenjin disconnect <name>`                                           | Signs out where the account allows it, deletes the sign-in and removes the account from every preference. Blocks stay.                                                                                |
| `tenjin config fallback on\|off --source <account>`                  | Whether Tenjin's own tool runs, from the balance and within the limits, when that account refuses a call before anything ran on it. Off by default: the call stops and offers it.                     |
| `tenjin status`                                                      | Whether Tenjin is on, the balance, today against the daily limit, the per-call limit, the connected accounts and their jobs, and the settings.                                                        |
| `tenjin request --operation <id> [--input '<json>']`                 | Read a routed operation, or run it from a script: the same result the request tool gives, under the same spend limits, with an exit code per status. It never asks for approval.                      |
| `tenjin usage [--since 7d]`                                          | Totals by day and by account from the local ledger.                                                                                                                                                   |

**Connecting.** [Setup and permissions](./agent-permissions.md#your-own-accounts) covers the sign-in itself. With no browser, `--paste` reads a key at a hidden prompt and `--from-env` reads it once from a variable; a key never goes through the chat. A job that needs a tool this account lacks is left out on this machine. The sign-in is encrypted in `~/.tenjin/sources/<id>.json`; the saved settings name the account but hold no credential. Connecting extends an existing account-wide preference, never replaces it, and never adds a blocked account. An address Tenjin has no map for is connected as itself and never named to the router.

**Calls on an account.** An account Tenjin maps can lead an offer. The hook offers it with no spend check, because the account's plan pays. Before the call, the CLI checks the settings and that the account is still connected here, then sends the billing call once with the account's credential; only a status poll repeats. The result is recorded in the ledger as an account call and receipted ("Apify · your account · 2 places"). Account calls never count toward `maxAutoSpend` or the daily limit. An offer on an account is free.

**When the account refuses** (sign-in expired, plan or rate limit) or its job fails, the call stops with the reason and the reconnect command. Tenjin then asks the router again, on the paid route, for the same task without that account (`{refused: <offer id>}`); that ask can cost a routing fee. An offer back is named with its price and runs only when the user picks it, or at once for an account with `config fallback on`. Once a replacement ran, the refused offer never runs. A call that reached the account's job and then failed is never switched, and its ledger row says the plan may have charged. A job still running returns `running` with a `job` id; `{job}` only checks it. A rule saved since does not stop it, because its billing call already went out, but nothing is sent while the account is disconnected or the settings cannot be read.

`{source}` lists a connected account's own tools for free and `{source, tool, input}` runs one. For an account Tenjin has no map for, each answer warns that Tenjin does not know its tools and that the user's plan pays. A mapped account's job tools run only through their jobs. With automatic use on, an account pick runs in place of a search or fetch, and a refusal there stops that one call.

## Routing fees and accounting

### Routing fee and deposit

An offer is free. Tenjin charges 15% of the estimated tool cost to route a paid run, in USDC on Base. The CLI checks the fee and the provider's maximum together against your spend limits. It checks the provider's price against the service spec too. If the quoted fee exceeds your limit, the CLI never substitutes the router's fixed $0.003 quote. It uses that quote only when the answer has none of its own. A router that predates routed operations can still charge for an offer on its paid route.

Fees are paid from a routing balance that Tenjin tops up from your wallet. A top-up is a deposit. Tenjin normally tops up in the background when its MCP server starts and when the routing balance runs below $0.003, and a paid call waits for a top-up in flight, within its deadline. With `router.enabled false` there is no startup top-up, and the first paid call tops up itself. A quote above $0.003 that exceeds the credit left carries its own deposit, so the call keeps its offer. A deposit is sized like this:

- **Target.** Tenjin starts with the suggested deposit (normally $0.05). If a fee needs more, the top-up can grow to cover the shortfall. Each deposit must fit both your per-call limit and your remaining daily budget, even for an approved run.
- **Reserve.** Tenjin keeps $0.01 in the wallet for provider payments. A wallet holding at least $0.10 and at least the target plus $0.01 deposits the target. A smaller wallet deposits $0.01, or what the next fee needs if that is more (never above the target), and no more than it holds above the reserve.
- **Skip.** When the next fee alone exceeds the limits or the wallet cannot fund it, Tenjin sends no deposit, skips the routing call and pays nothing. A balance read that fails or runs late does the same, with no warning, since nothing failed and nothing was paid. The next answer is still asked for. When the facilitator finds the wallet short as it verifies a deposit, that call gets no route, the wallet is reported as too low, and Tenjin does not retry.

A deposit meets your automatic limits (per-call limit, daily budget, creator allowlist) before it is signed and counts against automatic spending once, from the moment it is sent. Fees drawn from it do not count against the daily budget again, but each fee still obeys the per-payment policy and the creator allowlist, and a zero daily budget stops automatic fees even from a funded routing balance. An answered 4xx or 5xx releases the deposit's count, because the server settles nothing on those. An unanswered request does not release it and does not prove that no money moved. Unused routing funds stay yours and pay later routing fees, never provider calls.

Offers show no fee. `tenjin balance` shows the lifetime routing cost beside the funds set aside, and `tenjin status --json` shows the routing credit and the lifetime cost. The lifetime cost is the deposits sent less the credit they still hold, estimated locally; it is separate from today's spend. An install whose limits were approved before these terms is told them once, on its first routing call after the update. No limit changes.

### Whole-call limits

The CLI admits a plan for the whole call before signing: one automatic per-call total and the remaining daily headroom. Multiple takes and comparison options share that total; they cannot each claim a fresh per-call allowance. Each payment uses its admitted slot once, at no more than its planned amount. Reservations and duplicate guards are shared across processes.

Manual payments (an approved quote, `tenjin pay`) appear in reporting but do not use automatic headroom. `none` removes only the daily ceiling, not duplicate protection or reservations. A pending reservation expires 10 minutes after it was made or last renewed; a Neon call renews its own while its stream still sends.

### Uncertain authorizations

A signed payment authorization can be charged after the process stops. Treat it as spent when transmitted. `tenjin payments reconcile` releases eligible expired authorizations only after the chain proves they were unused, once per nonce and within the window that counted them. A seller saying a payment failed is not equivalent proof. The request tool reconciles a bounded number of records beside its ordinary work.

### Approval

An over-limit call returns `needs_approval` before payment. In Claude Code 2.1.214+, an `approve` tool shows the host's own prompt with the quote's total and purchase; that prompt is the approval, in every permission mode. The quote is single-use, lasts ten minutes and runs unchanged. If every payment in the run is refused for low funds, the quote stays open, so the person can add funds and approve it again. An approved call is manual spending outside automatic headroom, still bounded by the balance.

Hosts without this prompt, Codex included, refuse the over-limit call. A quote file or an agent's claim of approval cannot authorize a stored quote; only the host prompt can. A subagent cannot get approval and receives only automatically payable offers.

### Failure and balance

Tenjin reads no balance when it offers a tool, admits a plan or signs a provider payment. The facilitator checks funds when it verifies each payment; a payment it refuses as short of funds is reported as a low wallet, with no retry. A balance check cannot prevent a concurrent transfer or guarantee settlement. `tenjin balance`, `tenjin status` and `tenjin doctor` read the balance when you run them, and a once-a-day session-start notice reads it too.

A routing payment that cannot be made is skipped, with no second unpaid attempt. The next request still reaches the router, even after a missing-wallet or signing block: a free answer is used without touching the wallet, and another 402 neither unlocks nor signs. A wallet that cannot sign suppresses paid offers, and the routing notice says only that Tenjin could not pay for that answer and that answers needing no payment still work. Native tools stay usable. Lasting wallet, balance and policy problems are reported once; brief contention on the routing channel does not trigger another funding prompt. A free answer does not clear a wallet warning; the next completed paid routing call clears it with "Paid routing is working again.", which does not claim new funds arrived.

When the router is unreachable, Tenjin may pause routing locally for 60 seconds so each hook is not delayed. A timeout or an answered HTTP error does not start that pause. Doctor clears it after a successful reachability check. It checks whether the wallet can cover the probe's quoted fee, using $0.003 as an example when the probe has no quote. Reachability alone proves neither an active chat nor paid execution.

## Direct payments

`tenjin pay` is for a URL the user deliberately wants to pay. Quote first, show the endpoint, recipient, network, asset and amount, and obtain consent for that quote before a positive payment:

```bash
tenjin pay https://api.example.com/search -d '{"q":"example"}' --quote --json
# Only after the user accepts the returned quote:
tenjin pay https://api.example.com/search -d '{"q":"example"}' --max-price 0.05 --yes --json
```

Use the payable quote's amount for `--max-price`; it is a hard ceiling. Every invocation can pay again. A research request, fetched page or router refusal is not consent. Never use this command as an autonomous workaround for a refused request-tool call.

A deliberately added Claude Code shell rule is:

```text
Bash(tenjin pay:*)
```

It authorizes the verb and its flags, not a specific host or payment. Do not replace it with broad wallet/config rules. Installation uses `claude plugin install tenjin@tenjin` through Claude's own plugin commands; it does not add that shell rule.

For third-party endpoints, the supported live 402 is the quote. Missing listings or registry metadata do not need warning acknowledgement. Unavailable/incomplete registry verification or disagreement with an exact listing blocks payment unless this invocation supplies `--ignore-warnings`. That flag acknowledges registry evidence only; `--yes` records payment consent only. Neither bypasses the explicit cap, destination, supported challenge, balance check or automatic-router policy. Router execution cannot use `--ignore-warnings`.

`-X` supports GET, POST, PUT, PATCH and DELETE. A body uses POST, PUT or PATCH. `-d` sends JSON; `--data-raw` requires an explicit Content-Type. Repeated `-H` supplies ordinary requested headers, never payment, sign-in, bypass or transport headers. A 4xx/5xx after authorization may already have spent money: read the result and do not blindly retry.

Free delivery and entitled zero-price sign-in are distinct from positive payment. Zero-price authenticated reads can still need the wallet's identity without authorizing a charge.

## Jobs, files and records

A provider can accept a paid submission before its result is ready. Polling a job never pays: polls stay on the submission host over HTTPS, follow no redirects and cannot cause another purchase. A GET poll that meets the seller's own sign-in challenge is signed in once, only by the wallet that paid for the job; if this machine holds another wallet, nothing is signed, the job stays running and the answer names the wallet that paid, so a resume with that wallet collects the result. A POST poll's challenge is refused unsigned and stops the job, and so does any other 402. The [safety model](./safety-model.md#destination-and-result-limits) has the exact rules.

Ordinary calls wait up to the client budget. Claude Code 2.1.212+ can move a long call to the background and show progress until the job's `maxWaitS`. The job ID in the response resumes it until its keep time expires. Job files hold polling state, never a payment header. Multiple takes have independent request keys and exactly one submission payment each.

| Local location under `~/.tenjin` | Purpose                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------- |
| `paid/ledger.jsonl`              | Masked sent parameters, provider, amount, settlement information and saved files. |
| `spend.json`                     | Exposure, reservations and duplicate-payment accounting.                          |
| `progress/`                      | Kept specs, shown offers and redirection state; short-lived.                      |
| `downloads/`                     | Delivered media and files.                                                        |
| `results/`                       | Complete provider responses when the inline result is projected; kept for a day.  |
| `jobs/`                          | Private job state used for unpaid polling/resume.                                 |
| `quotes/`                        | Private, short-lived quotes for supported host approval.                          |

Report pending, paid, delivered and verified separately. An HTTP success, a saved file or an open checkout is not settled payment.

## Context and records

The guide's [sharing section](./agent-permissions.md#what-the-hooks-send) describes what routing sends. In addition:

- Hooks read only a validated transcript of this session or a permitted subagent. A first prompt can route on its own text before its transcript exists. Any other transcript path sends and pays nothing.
- A delegated task is routed as its own current message with bounded prior context. Subagents share the same wallet, reservations and limits; they are not separate daily budgets.
- Session and install IDs link offers and outcomes. An execution report holds the offer ID, outcome, HTTP status, duration and which side refused, not the input or result. An ignored-offer report holds its ID and the reason (expiry or native use), not task text.

## Host integration

Claude Code's plugin registers the `router` MCP server and hooks that run Tenjin's verified runtime. Native searches and fetches, prompts, delegated tasks and questions can trigger suggestions. A redirect applies at most once per native call per agent in its retry window, so the agent can retry with its native tool. Free docs notes do not block a native search. A registered plugin is not proof of use: a real prompt or tool call is.

The plugin permits its request tool and denies model use of its internal hook tool. It authorizes no shell command. Its optional visual mod only reads existing state and results to draw tool rows; it grants no permissions and changes no prompts or config. See [subagent jobs](./subagents.md) for cancelling workers and reading stored results.

Without a runnable Claude binary, a folder installation can register the same plugin. An older settings-based installation stays until the plugin has loaded; Tenjin then removes only its own entries and keeps unrelated hooks and settings. The switch needs a new session. Until the plugin has loaded once, both installations stay registered, and the old hook legs stay silent in any session the plugin serves.

Codex uses its own plugin and trust APIs; [setup](./agent-permissions.md#codex) covers its hooks and approvals. Three MCP hook legs route the prompt and the calls before and after web tools; other hooks deny model use of the internal tool and permit the request tool under local spend controls. Trust is read back from Codex: Tenjin never invents trust hashes or enables unrelated hooks. A Codex too old for MCP hook calls keeps its earlier plugin and gets an upgrade instruction. A denied web search can be retried natively.

## Runtime and wallet storage

Installation creates a wallet if absent, fills spending defaults only as authorized, registers the selected host and prepares `~/.tenjin/runtime`. Node/package checksums and a candidate self-check precede switching. Launchers use that runtime by absolute path and do not depend on a later system Node change. Foreign launchers and user shell profiles are not overwritten. `--no-router` sets `router.enabled false`; a later install keeps it. `--project` limits Claude installation to that project; Codex is user scope.

The encrypted wallet and credential metadata remain outside the runtime. Decryption stays in the CLI and the signer is reused inside the session's MCP process. [Wallet storage and recovery](./agent-permissions.md#wallet-passphrase-storage) covers credential stores and repair; the [safety model](./safety-model.md) records destination-check limitations and deployment-origin trust.

Update verifies npm provenance, tarball integrity and the pinned Node before activating a build. Existing sessions retain their old process until restarted; the previous runtime remains while referenced. Uninstall removes owned integrations and the shared runtime only after no installation remains, while keeping the wallet, ledger and configuration. Maintainer release procedures live in [RELEASING.md](https://github.com/BackTrackCo/tenjin-agent/blob/main/RELEASING.md).

## Worker refunds

On a router with worker refunds enabled, `tenjin balance` shows the pending Claude worker refunds, each with what its channel held on chain at the last check and why it waits (`waiting` in JSON), and the USDC confirmed returned to this wallet. Before a refund is signed, Tenjin reads the channel's balance on chain and rebuilds a local record that missed a deposit. `tenjin status --json` and `tenjin balance --json` report these records under `modelInferenceRefunds`. A refund pending at a router you configured earlier is listed with that router's address (`pendingElsewhere`) and is retried only while that router is the configured one, because a refund request carries a wallet proof. Deposits count toward the automatic spend limits when sent; a confirmed refund comes off the daily budget's count, and a pending one stays counted.
