# Troubleshooting

Start with `eververb doctor`. Read setup, current-session and paid-routing results separately: an unchecked result needs a real check, and a registered plugin can still need a new session. Follow the command it prints for the current host or project. Doctor does not buy a tool call.

If checkout opened but the money has not arrived, run `eververb balance` before paying again; `eververb balance --wait` watches until it lands. Running `eververb fund` again while a payment is on its way waits on that payment instead of opening a second checkout. An unreadable balance is not evidence that the first payment failed.

## EverVerb cannot unlock the wallet

Claude Code's message line, the session's first message or `eververb doctor` says EverVerb cannot use its wallet, and names one of these reasons. Until it is fixed, EverVerb does not route lookups and paid lookups do not run; your assistant's own tools keep working.

- **`no saved wallet passphrase can be reached`.** The passphrase was never saved where Claude Code can read it, or the file EverVerb saved it in is gone. Run `eververb wallet repair` (below).
- **`the saved wallet passphrase does not open the wallet`.** The keychain or the passphrase file holds a passphrase, but not this wallet's. Run `eververb wallet repair` (below).
- **`EVERVERB_WALLET_PASSPHRASE is set but does not open the wallet`.** The variable in the environment Claude Code starts from is wrong, and no saved passphrase opens the wallet either, so removing the variable alone does not unlock it. Run `eververb wallet repair` (below) first, then remove the variable (below).
- **`the keychain holding the wallet passphrase is locked or did not answer`.** The passphrase is saved, but the keychain did not hand it over. Unlock your keychain (or log in to the desktop session) and retry. Nothing needs repairing, and EverVerb never switches to another passphrase on its own.

### Run `eververb wallet repair`

Run it yourself, in a terminal: it asks for the passphrase (or uses `EVERVERB_WALLET_PASSPHRASE` when that opens the wallet). Never paste the passphrase into chat, and never put it on a command line. It is not pre-approved for your assistant, which should ask you to run it and never ask for the passphrase.

```bash
eververb wallet repair
```

It checks that the passphrase opens this wallet, saves it the way `eververb wallet create` does (see [Wallet passphrase storage](./agent-permissions.md#wallet-passphrase-storage)), and never rewrites `wallet.json`. Then start a new Claude Code session. Saving is not the proof: the next session says "EverVerb wallet unlocked." on its first prompt, or why not, and `eververb doctor` shows what that session's router saw.

### Remove a wrong `EVERVERB_WALLET_PASSPHRASE`

Only when a message says the variable is wrong (`EVERVERB_WALLET_PASSPHRASE is set but wrong; remove it.`, or repair's own line), remove it from the environment Claude Code starts from, and delete the line that exports it from your shell startup file (repair names the file and line). When the reason is `EVERVERB_WALLET_PASSPHRASE is set but does not open the wallet`, run `eververb wallet repair` first: no saved passphrase opens the wallet until it does.

```bash
unset EVERVERB_WALLET_PASSPHRASE
```

Then quit Claude Code fully and start a new session from that shell: a running Claude Code keeps the environment it started with. A correct variable still wins: it is used before any saved passphrase, so leave one that works.

### A lost passphrase

If nobody has the passphrase any more, nothing can open the wallet, and USDC sent to it stays there. `eververb wallet create --replace` archives the old wallet only when it can open it, so it refuses here rather than strand those funds unannounced. To start over, move `~/.eververb/wallet.json` aside (keep the file, in case the passphrase turns up) and run `eververb wallet create`.

## EverVerb stopped after a Node upgrade (`Executable not found`, `cache-miss`)

The router fails to start in Claude Code or shows `cache-miss`, a terminal says `eververb: command not found`, or `eververb doctor` cannot run at all.

An older installation may point into npm's global folder for a removed Node version. EverVerb's current installer gives the plugin its own runtime.

Ask your agent to reinstall it:

```text
Install EverVerb from eververb.com
```

Or follow the [official installation instructions](https://eververb.com/agents); the installer includes Node and needs no npm or working `eververb` command. For a project-only installation, pass `--project` to the installer from that project folder. Follow the installer's activation instruction. EverVerb runs from `~/.eververb/runtime` on its own Node, so a Node upgrade or `npm rm -g eververb` no longer stops it. Your wallet, spend ledger and settings stay where they were.

### The launcher says the runtime is missing

`eververb: EverVerb's runtime is missing (…)` means the files in `~/.eververb/runtime` that the `eververb` command runs are gone. Use the same official installer above, keeping `--project` for a project-only installation, then follow its activation instruction.

### `eververb` not found in a terminal

Install puts the `eververb` command in `~/.local/bin`, and says so when that folder is not on your PATH. Add it for zsh:

```bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
```

or for bash (`~/.bash_profile` on macOS):

```bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
```

Then open a new terminal. Inside Claude Code, the plugin's own `eververb` is at the end of the Bash tool's PATH, so your assistant finds it when nothing earlier on PATH is named `eververb`.

### Removing EverVerb

Run `eververb uninstall --all` to remove the plugin, runtime and launcher; your wallet stays. If you installed with npm, run `npm uninstall -g eververb` afterward. If you already removed the npm copy, `~/.local/bin/eververb uninstall --all` still works.
