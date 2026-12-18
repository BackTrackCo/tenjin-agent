<p align="center">
  <img src="./assets/icon.png" alt="EverVerb" width="96">
</p>

<h3 align="center">The tool router for coding agents.</h3>

<p align="center">
  <a href="https://www.npmjs.com/package/eververb"><img src="https://img.shields.io/npm/v/eververb?color=C85A3B&label=npm" alt="npm version"></a>
  <a href="https://github.com/BackTrackCo/eververb-cli/actions/workflows/ci.yml"><img src="https://github.com/BackTrackCo/eververb-cli/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/works%20with-Claude%20Code-1C1A17" alt="Works with Claude Code">
  <img src="https://img.shields.io/badge/Codex-experimental-1C1A17" alt="Codex experimental">
  <a href="https://www.x402.org"><img src="https://img.shields.io/badge/payments-x402-8C9A7E" alt="Payments via x402"></a>
</p>

EverVerb suggests tools when they can help your agent, and one local wallet pays per call. Your agent can also browse the catalog and choose a tool directly. This repository contains the CLI and Claude Code/Codex integrations. For the product overview and getting started, visit [eververb.com](https://eververb.com).

<p align="center">
  <a href="#why">Why</a> ·
  <a href="#install">Install</a> ·
  <a href="#try-it">Try it</a> ·
  <a href="#what-your-agent-can-do">Tools</a> ·
  <a href="#wallet-and-limits">Wallet</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="./assets/demo.gif" alt="EverVerb in Claude Code: research, live crypto prices, company lookup, email verification, and computation" width="720">
</p>

## Why

Giving your coding agent good tools is a chore:

- **A key for every tool.** Sign up, pick a plan, paste an API key. Five tools, five accounts.
- **MCP servers crowd the context.** Each one loads its tool list into every session, needed or not.
- **Your agent forgets anyway.** It reaches for plain web search, so you write rules, and it still slips.
- **Some tools you need once.** A one-off lookup isn't worth the setup.

With EverVerb, install once and keep working. The router suggests tools when they help; the agent can also look for a tool itself. One wallet replaces separate provider accounts and keys for the tools in the catalog.

## Install

### Ask your agent

Paste this into Claude Code or Codex:

```text
Install EverVerb from eververb.com
```

### Install it yourself

**macOS / Linux** — no Node.js or npm required:

```sh
curl -fsSL https://eververb.com/install.sh | sh
```

**Windows** — run in PowerShell:

```powershell
irm https://eververb.com/install.ps1 | iex
```

**npm** — on any platform:

```sh
npm install -g eververb
eververb install
```

Setup asks about spending limits. It then offers **Add funds**, which opens the fund page in your browser to pay or enter a code; EverVerb carries on as soon as the money lands. With **Not now**, your agent asks when a task first needs a paid tool. Follow the activation step.

Claude Code is supported; Codex is experimental. [Supported systems, setup and permissions →](./docs/agent-permissions.md)

**Coming from Tenjin?** `eververb install` replaces it. It adds EverVerb's tool names beside Tenjin's in your Claude Code permission rules and agents, sets EverVerb up for the same agents and projects, then removes Tenjin's plugin, launcher and runtime. EverVerb uses Tenjin's `~/.tenjin` folder, so your wallet, balance and settings stay the same. A global npm `tenjin-cli` stays until you run `npm uninstall -g tenjin-cli`.

## Try it

Once funded and activated, choose one prompt to try:

**Look up a company**

```text
Use EverVerb to find the company profile for stripe.com.
```

**Generate an image**

```text
Use EverVerb to generate a hero image of plum blossoms in ukiyo-e style.
```

**Make a voiceover**

```text
Use EverVerb to make a 10-second welcome voiceover for my app.
```

## What your agent can do

| Your agent needs                  | Provider examples               | Provider price |
| --------------------------------- | ------------------------------- | -------------- |
| Library docs                      | Context7                        | free           |
| Web search and page reads         | Exa, Firecrawl                  | 0.1¢ to 1.5¢   |
| Math and live crypto prices       | Wolfram Alpha, CoinMarketCap    | 1¢ to 2¢       |
| People, companies and emails      | Apollo, Hunter, CompanyEnrich   | 0.8¢ to 5¢     |
| X and Reddit                      | glim                            | 0.1¢ to 1¢     |
| Images                            | GPT Image, Nano Banana, Recraft | 3.5¢ to 14.4¢  |
| Voiceovers, sound effects, music  | ElevenLabs, Google Lyria        | 1¢ to 12¢      |
| Video clips                       | MiniMax Hailuo                  | 15.5¢ to 84¢   |
| Papers and SEC filings            | arXiv, PubMed, SEC EDGAR        | 0.3¢ to 4¢     |
| Instagram, TikTok and Google Maps | Scrape Creators, Google Maps    | 2¢             |
| PDFs, screenshots and hosting     | Cloudflare and others           | 0.2¢ to 50¢    |
| Subagents                         | Gemini 4 Neon                   | Usage-based    |

Example provider prices vary by tool and inputs and exclude EverVerb's routing fee. The quote for your call applies; [the full catalog has every tool and its current price →](https://eververb.com/tools)

Browsing and inspection are free. A selected tool pays only its provider; selected Context7 docs need no wallet or routing fee.

To look outside Tenjin's catalog, `tenjin discover "<need>"` searches the public x402 Bazaar registries and pays no one. [How discovery works →](./docs/router-reference.md#endpoint-discovery)

## Wallet and limits

| Automatic spending               | Default |
| -------------------------------- | ------- |
| Daily budget shared across chats | $5      |
| Per-call limit                   | $1.00   |

A new chat does not reset the daily budget. Set any non-negative per-call USD limit with up to 6 decimal places; `0` blocks positive automatic payments. Routing fees vary by answer. Tool charges are separate. [Limits and approval →](./docs/agent-permissions.md#what-bounds-a-payment)

## Commands

| Command                     | What it does                                        |
| --------------------------- | --------------------------------------------------- |
| `eververb fund 5`           | Add $5 in your browser, and watch it land           |
| `eververb balance`          | Your balance and limits                             |
| `eververb status`           | On or paused, balance, accounts and settings        |
| `eververb usage`            | What lookups cost, by day                           |
| `eververb config`           | Your rules: block, prefer or limit tools            |
| `eververb config names exa` | Every name a rule can use, such as Exa              |
| `eververb connect apify`    | Use your own Apify, fal, Firecrawl or Exa account   |
| `eververb disconnect apify` | Forget a connected account here                     |
| `eververb doctor`           | Check setup and payment readiness                   |
| `eververb update`           | Update EverVerb                                     |
| `eververb uninstall`        | Remove EverVerb from your agent; your balance stays |

`eververb fund --usdc` shows the address to send USDC to from a crypto wallet instead. `eververb wallet fund` and `eververb wallet balance` still work. Have a code? Run `eververb fund` and enter it under **Have a code?** on the page.

Calls on your own account bill its plan, not your EverVerb balance. [Your own accounts →](./docs/agent-permissions.md#your-own-accounts)

## Privacy and help

Routing sends relevant task context to EverVerb, with known secrets masked. Tool-result bodies are excluded. The wallet key stays local. [What is sent and retained →](./docs/agent-permissions.md#what-the-hooks-send)

- [Setup and permissions](./docs/agent-permissions.md): installation, activation, spending and sharing.
- [Troubleshooting](./docs/troubleshooting.md): a failed install, locked wallet or missing tool.
- [CLI/MCP reference](./docs/router-reference.md): request forms, payments and host details.
- [Safety model](./docs/safety-model.md): trust boundaries and remaining limitations.
- [Request a tool](https://github.com/BackTrackCo/eververb-cli/issues/new?title=Tool%20request%3A%20&labels=enhancement) or [report a bug](https://github.com/BackTrackCo/eververb-cli/issues).

## Development

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the local build and targeted tests. [RELEASING.md](./RELEASING.md) covers exact-package checks, release acceptance and recurring QA.

Integrating another agent host? Start with the [request tool and host contracts](./docs/router-reference.md), then the server's [API reference](https://tenjin.sh/llms-full.txt).
