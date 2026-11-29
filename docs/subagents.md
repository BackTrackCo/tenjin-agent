# Subagents

Claude Code and Codex run new subagent assignments through their native tools. Subagents share the wallet and spending limits for routed tool calls.

## Existing Tenjin workers

In the Claude Code session that owns a Tenjin worker, pass its job ID as `cancel` to the `subagent` tool to stop it. Pass the ID as `offer_id` to retrieve its stored result after it finishes. Retrieving a result starts no worker and costs nothing.

[Worker refund status](./router-reference.md#worker-refunds)
