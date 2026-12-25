<h1 align="center">consumption-bar</h1>

<p align="center"><em>What this session is spending, in one card above the prompt.</em></p>

<p align="center">
  <a href="https://github.com/epommier/cm-consumption-bar/tags"><img alt="release" src="https://img.shields.io/github/v/tag/epommier/cm-consumption-bar?style=flat-square&color=cba6f7&label=release"></a>
  <a href="https://github.com/epommier/cm-consumption-bar/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/epommier/cm-consumption-bar/ci.yml?style=flat-square&color=cba6f7"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-cba6f7?style=flat-square"></a>
  <a href="https://claude.com/claude-code"><img alt="Claude Code 2.1.287+" src="https://img.shields.io/badge/Claude_Code-2.1.287%2B-cba6f7?style=flat-square"></a>
</p>

<p align="center">
  <b><a href="#install">Install</a></b> · <b><a href="#what-you-see">What you see</a></b> · <b><a href="#the-board">The board</a></b> · <b><a href="#behaviour">Behaviour</a></b> · <b><a href="#develop">Develop</a></b> · <b><a href="CHANGELOG.md">Changelog</a></b>
</p>

<p align="center"><img src="docs/consumption-bar.png" alt="The consumption card: model, effort, cost, lines changed, and one bar per rate-limit window with a reset countdown and a forecast" width="900"></p>

## TL;DR

A [Claude Code](https://claude.com/claude-code) mod. One card, always above the prompt:

- the model, its effort level, the session cost, and the lines you added and removed;
- one bar per rate-limit window (5h, 7d, any other your plan reports), with a countdown to the reset;
- a forecast of where each window will land by its reset, learned from your own pace.

And one command, `/consumption-board`, that opens a page with your usage over all sessions.

```sh
claude plugin marketplace add https://github.com/epommier/cm-consumption-bar
claude plugin install consumption-bar@cm-consumption-bar
```

It draws no context window. Pair it with [context-bar](https://github.com/hamzafer/claude-code-mods), which sits right under this card.

## Install

Needs Claude Code 2.1.287 or newer, on Windows, macOS, Linux or WSL.

The [board and its history](#the-board) also need [Node](https://nodejs.org) 22.13 or newer on the `PATH`. Without it the card works, and no history is saved.

```sh
claude plugin marketplace add https://github.com/epommier/cm-consumption-bar
claude plugin install consumption-bar@cm-consumption-bar
```

Try it on a checkout without installing:

```sh
claude --plugin-dir mods/consumption-bar
```

## What you see

| Part | Reads as | Meaning |
|---|---|---|
| 🧠 model `[effort]` | `Fable 5.1 [high] · 🎚️ 46%` | The current model and the effort level the last request reported. |
| 🎚️ model limit | `🎚️ 46%` | The usage limit scoped to the active model, shown only when that model has one. |
| 💰 cost | `$10.05` | What this session has cost so far. |
| ✏️ lines | `+220/-37` | Lines added and removed by `Edit` and `Write` this session, subagents included. |
| Window bar | `5h ████░░ 52% resets in 17m` | How much of the window is used, and when it resets. The countdown moves every minute. |
| 📈 forecast | `████░░ 55%` | Where the window should land by its reset, at your pace. |

### Colours

| Signal | Green | Yellow | Red |
|---|---|---|---|
| Window badge | below 75% | 75% and up | 90% and up |

| Effort | low | medium | high | xhigh | max |
|---|---|---|---|---|---|
| Colour | gray | blue | yellow | orange | red |

## The board

`/consumption-board` updates the usage history, builds a page from it and opens the page in your browser: threads, agent time, tokens, estimated cost, tools, subagents and plan limits, by period, project or thread. If no browser can be opened, it prints the path of the page.

**What is saved, and where.** At each session start the plugin reads the Claude Code transcripts on this computer in the background. It also saves a sample when a plan limit moves. Everything stays in the `consumption-history` folder of your Claude config folder (`~/.claude`, or `CLAUDE_CONFIG_DIR`):

- `history.db`: for each session, its ID, title, project path, transcript path, Claude Code version and cost; for each reply and tool call, its time, model, tokens, duration and outcome; the names of the tools, skills, plugins, MCP servers and subagents used, and the short description each subagent was given; and the plan limit samples. Never the text of a prompt or a reply, and no other tool input or output.
- `board.html`: the last page built. It loads and sends nothing, but it shows titles, descriptions and project names: look at it before you share it.

The history is never pruned, so it outlives the transcripts Claude Code deletes. Uninstalling the plugin leaves it there: delete the folder to remove it. Windows and WSL have separate config folders, so each has its own history.

**Cost is an estimate** at Anthropic's list prices, not your bill. Models on Amazon Bedrock and Google Cloud count at the same list prices, without regional premiums. A model without a known price shows as `unknown`.

## Behaviour

- **Forecast.** Blends your usual pace, the median peak of your last 8 finished windows, with the current window's own rate, which takes over as the window runs. Until a window has finished, the pace defaults to 50% at reset. Right after a reset, when nothing can be projected yet, the column shows an empty gray bar with `--%` so the rows keep lining up. The forecast disappears when the row is too narrow to draw it.
- **Forecast colour.** The forecast bar and badge are blue, and red from 90%. Values are capped at 100%.
- **Model limit.** Read through the host's usage endpoint (the credential never reaches the plugin) and refreshed at most once a minute when rate limits change. Silently absent without a first-party login, on a gateway, or on any error.
- **Remembers.** Effort and line counts survive restarts and resumes. The learned pace is shared across sessions. Saved sessions older than 7 days are pruned.
- **Hides itself** when nothing is measured yet (for instance right after `/clear`), while a survey is open, and when the prompt body is narrower than 24 columns. Off a subscription there are no windows, so only the header shows.
- **Fails soft.** If the engine reports an error, the card shows less. It never breaks the prompt.

## Develop

```sh
claude plugin validate mods/consumption-bar
claude plugin test mods/consumption-bar
node --test mods/consumption-bar/board/board.test.mjs mods/consumption-bar/history/history.test.mjs
```

Inside a running Claude session the tests may refuse to run. Use a scratch config:

```sh
CLAUDE_CONFIG_DIR=$(mktemp -d) claude plugin test mods/consumption-bar
```

CI runs all of them on every push, the Node tests on Linux, Windows and macOS. See [CHANGELOG.md](CHANGELOG.md) for the version history.

## License

MIT, see [LICENSE](LICENSE).
