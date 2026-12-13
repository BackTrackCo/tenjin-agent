---
'eververb': minor
---

The CLI is now EverVerb. Install it with `curl -fsSL https://eververb.com/install.sh | sh` or `npm install -g eververb`, and run it as `eververb`. It talks to https://eververb.com, keeps its data in `~/.eververb`, reads only `EVERVERB_*` variables, stores secrets under the keychain service `eververb`, and registers the Claude Code plugin `eververb@eververb-cli` (tools `mcp__plugin_eververb_router__*`) and the Codex plugin `eververb`. It carries nothing for older Tenjin setups: it no longer reads the shared passphrase slot of wallets made before per-wallet entries, has no `wallet reclaim-subagent-credit`, no longer removes the retired standalone skills, and treats tenjin.blog as an ordinary host.
