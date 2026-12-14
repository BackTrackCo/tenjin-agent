# Router internals

This page is for contributors and host integrators. It holds the wire formats and mechanics behind the [CLI and MCP reference](./router-reference.md). Users do not need it to use Tenjin.

## Settings on the wire

Every routing form (hooks, `{query}`, `{tool}`, `{tool, query}` and `{browse}`) sends `settings` and `mcp` in `accepts`, and a `settings` field: the normalized rules, automatic use when on, the sources usable on this machine (`tenjin` and every account connected here that Tenjin has jobs for) and their `sha256:` hash. An answer the router decided under them echoes the hash as `settingsHash`, which is kept with every saved spec and quote.

Before any call runs (ordinary, choice set, count, approved quote, server-built or automatic), the CLI compares that hash with the hash of the rules saved now. A mismatch, or no hash while any rule is saved, refuses before provider HTTP, signing or credentials, with `reasonCode` `settings_changed` or `settings_unconfirmed`. Rules this build cannot read refuse with `settings_unreadable`.

Each write merges under the config lock. `--json` output carries the typed ids and the explanation in full sentences.

## Names

`tenjin config names` reads the router's free identities, then the copy the last read kept, and fails only when there is neither. `--json` carries `groups` (each a `kind`, its `flag` and its `names`, with `id`, `label`, a task's `category` and an account's `connected`), the `total`, and `live: false` with the `reason` when the saved copy answered.

An operation resolves each name against a fresh identities read before anything is written: the exact id, then an id or label equal to it ignoring case, then one equal once spaces, hyphens and punctuation are set aside. An unknown name's fix names the same name under another kind the operation takes, or else the closest names of its own kind, and always ends with `See every name: tenjin config names <word>`. `--json` carries these in `error.details` as `candidates`, `elsewhere` and `names`. Unblock and reset resolve saved rules through the labels last read.

## Automatic use

With automatic use on, Claude Code's plugin asks the request tool's plugin-only `decide` form before a main-agent WebSearch or WebFetch. Only an answer carrying `bound` (the offer id and the complete input the router built from that search or URL) runs, unchanged, through the ordinary executor with the same settings check and limits. Anything else, a price over the limits included, hands the call back to the ordinary hooks, which offer from the same answer. A call run in place is reported and recorded with `via: "swap"`.

## Connected accounts

Connecting resolves the name against the free identities read: for a client that sends `mcp`, a source row may carry `connectable` (its MCP server, its sign-ins, how a pasted key is sent, and every tool its maps call). Sign-in uses the MCP SDK's `auth()`: Tenjin's client document (`https://tenjin.sh/oauth/client-metadata.json`) where the authorization server takes one, dynamic registration otherwise, PKCE and a state check, with the redirect on `127.0.0.1` ports 28541 to 28543. The sign-in is sealed with AES-256-GCM in `~/.tenjin/sources/<id>.json`; its key is in the OS store under `tenjin-cli` / `source:<id>:<folder>`. A token refresh runs in one process at a time, under a lock beside the vault. The config writer saves the descriptor in `router.sources`, with no credential.

A mapped account's offer spec carries `source`, the MCP call on the account (its arguments as a template, a status poll and a follow-up) and `requires: ["mcp"]`, with no URL, credential or price. `{id, input}` runs the settings check, checks the account is still connected here, claims the offer once, checks again at the boundary and calls the account with its credential in the request headers. The result is cut to its promised fields, with the whole response saved, and recorded with `settlement: "account"` and its `source`.

A refusal is asked about again with `{refused: <offer id>}`, the usual envelope and no query. The router routes that offer's own turn again with the account left out for this one answer, under the settings sent, and answers as a query is answered. A `native` answer leaves the account's own error. An account no longer connected here is not asked again for.

## Routing deposits

A routing call first asks without a payment, so a free answer can return while a top-up is in flight; a paid retry waits for that top-up within the call's deadline. Background top-ups use a `warm` call that settles at $0. With `router.enabled false` there is no background top-up, and the first paid call tops up itself. A router without the `warm` form gets inline deposits.

The balance lookup that sizes a deposit takes at most two seconds, inside the call's own deadline. With the built-in default RPC, it can fall back to PublicNode, then dRPC, within the same two seconds; an RPC you configured is the only one asked. Each is asked once. A fee that the routing balance already covers is paid without a balance read.

The once-only notice of the routing terms is shared between the hook message and the request tool's result. Browsing, inspection and selected-tool calls neither show nor consume it.

## Spend records and approval

`spend.json` separates automatic exposure, pending reservations and manual exposure. Older records without that distinction count as automatic until their window expires. After a crash, a reservation expires 10 minutes after its last renewal.

The over-limit `approve` tool carries `anthropic/requiresUserInteraction`, which makes Claude Code show its own prompt.

## Routing context

- A host known to lack the request tool is not redirected into it.
- In Claude Code, the suggestion for a delegated task reaches the subagent as start-up context (`SubagentStart`), not as a line added to the Agent call's prompt, so auto mode does not refuse the call as changed after its review. A call that starts a teammate or a remote agent still carries it in its prompt.
- `accepts` advertises supported contract features, including `catalog`, `spec`, `label`, `fields`, `jobs`, `headers`, `note`, `tolerant` and `settings`. Required unknown features are refused without paying. Unknown optional fields do not turn off validation of known fields.
