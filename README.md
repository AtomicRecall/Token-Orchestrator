# Token Orchestrator

A live, neural-network-style front end for the plan -> code pipeline:

![The solar system view: the brain is the sun, the agents are planets, and Mission Control on Earth answers a check by radio](docs/screenshots/solar-system.png)

```
you ──prompt──▶ orchestrator ──▶ planner: Claude or any cloud AI (plans, writes PLAN.md, ends with "HANDOFF: offload")
                     │                                   │
                     ◀──────── summary ◀── Inkling (local model via offload.ps1: codes, runs check, retries)
                                                      │
                                        Brain.md / STATE.md / Claude memory grow
```

Everything is streamed to the browser as it happens:
- your message travelling to Claude
- Claude's thinking, text and every tool call (file reads, edits, searches) with its result
- the project briefing going to the planner, and the handoff of PLAN.md to the local model
- Inkling's live output, the acceptance check (PASS/FAIL), and the offload summary going back to Claude for review
- every file each AI touches (file neurons light up in that AI's colour)
- the project's "brain" (Brain.md, STATE.md, Claude's memory for the project) growing, line by line

## Screenshots

**Mission Control** (solar system view): the acceptance check is NASA's Building 30 in Houston. The rocket carries your message between the planets but never lands here; the check goes back and forth by radio.

![Mission Control on the Earth, with radio waves leaving its dish and the rocket parked farther round the globe](docs/screenshots/mission-control.png)

![Mission Control up close](docs/screenshots/mission-control-close.png)

**Classic graph**: the agents as nodes in a marble hall, with the live stream on the left.

![The classic graph view while the local coder edits files](docs/screenshots/classic-graph.png)

**Settings**: the planner, its planet and the free models it can use.

![The planner settings with the model list open](docs/screenshots/settings.png)

The pictures show the built-in simulation on a made-up project.

## Install and start

One-time setup (checks what the pipeline needs, makes the icon, adds Desktop and Start menu shortcuts):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "E:\GithubRepos\Token Orchestrator\install.ps1"
```

Then open **Token Orchestrator** from the Desktop or the Start menu (or double-click `Token Orchestrator.cmd`).
It opens in **its own window**: an Electron shell (its own Chromium, GPU accelerated) in `desktop/`, not your browser. The window has no Windows title bar: drag it by the app's top bar (double-click there to maximise), and close it with the **X** at the top right (**–** minimises).
The window starts the server with no console window, shows the app, and stops the server when you close it.
While a run is going, it asks first. If the server is already running, the window just connects to it. Opening the
app a second time brings the open window to the front.

- **Keys:** F5 or Ctrl+R reloads, F11 is full screen, Ctrl + / Ctrl - / Ctrl 0 zoom, and F12 opens the developer tools.
- **Links:** web links open in your normal browser. Attachment previews open in a small window of their own.
- **Files:** Electron keeps its cache and the window size in `state/electron/`. Server output goes to `state/server.log`.
- **Setup:** `install.ps1` installs the window (`npm install` in `desktop/`, about 100 MB) when Node.js 22+ is present.
  Without Node it falls back to the old way: a minimized server window and your browser at http://127.0.0.1:8777/.
  `start.ps1` always uses that browser mode.

Needs Python 3.10+ (standard library only, nothing to pip install).

## Choose the planner (Claude or another cloud AI)

Click the gear (or the planner's pill in the header). Pick:

- **Claude Code**: the default. Runs the Claude Code CLI headless with your Claude sign-in.
- **Other cloud AI**: any OpenAI-compatible chat API. Presets: OpenAI, Google Gemini, OpenRouter, xAI Grok,
  DeepSeek, Mistral, Groq, Requesty, NVIDIA (free at build.nvidia.com, 40 requests a minute), or **Custom** (any base URL, for example a company gateway or LM Studio on another machine).

Set the **name shown** and the **colour**: the planner's node, pill, legend, stream cards and file
neurons all use them, so you can always see which AI is planning. Then the model (**Load list** asks the
provider for its models), the API key, and optionally $ per 1M tokens for a cost estimate. **Test connection**
sends one tiny message. Saving a different planner or model starts a new thread.

API keys typed in Settings are stored only on this computer in `state/secrets.json` and are never sent back
to the browser. Or leave the key empty and set the provider's environment variable (for example `OPENAI_API_KEY`)
before starting the app. Model names in the presets are only starting points: providers rename models often.

A cloud planner gets the same job as Claude, with these tools, all locked to the project folder:
`list_dir`, `find_files`, `search`, `read_file`, `write_file`, `edit_file`, and read-only `git`
(status, diff, log, ls-files, show). The project's `CLAUDE.md` (and `AGENTS.md` if small) is included as
its instructions. It cannot run any other command; Inkling still does the coding through offload.ps1.

### No stale plans

A handoff (`HANDOFF: offload` or `HANDOFF: check`) only goes ahead when PLAN.md was rewritten during the current
request. A re-plan after a failed run must also differ from the plan that failed. If the planner typed the plan
into its reply instead of saving it (this happens when the token budget takes its tools away), the app saves that
plan as PLAN.md itself. Otherwise it asks the planner once to write it. If PLAN.md is still the old plan, the app
stops with an error instead of handing the old plan to the local coder.

The planner only comes back to you with a question or a finished report. If a reply stops at what it is about to
do ("Let me read X:"), the app tells it to go on in the same turn (twice at most), so it keeps what it already
read. If its tools were taken away by the token budget, it is told to write the whole plan instead. A full plan
typed into a reply without the `HANDOFF: offload` line is saved as PLAN.md and handed to the local coder anyway.

### Checks that prove the work

- `findstr "two words" file` finds EITHER word, so it passes on files that only have one of them. The app rewrites
  it to `findstr /C:"two words" file` (the whole phrase) in PLAN.md before any check runs, and says so.
- After an offload run the app compares the code files listed under `## Files` in the plan with how they were
  before the run. Any the local coder left untouched are shown as an error, and the planner is told the work is
  NOT done (a passing check is no proof) and must finish it instead of reporting success.

### Build after changes (always fresh output)

Settings > Planner > **Build after changes** holds one command per project (stored in `build_after` in
config.json). When a request changes code (files other than `*.md`), the app runs that command itself in the
project folder at the end of the request, whatever check the planner chose. So the project's output (for
example `viewer.html`) is always rebuilt. It skips the build when nothing but notes changed, or when the planner
already ran that same command with `HANDOFF: check` after the last change. A failed build shows as an error
with the command's output. No tokens are used. When it passes, a card says the output is up to date and ready to open,
with the path the build printed.

### Free models only (the model picker)

**Load list** in Settings > Planner reads the provider's own model list and, with *Only free models that work
with this app* ticked, shows only models that cost nothing and take this app's requests (chat with tool calls):

- price: OpenRouter and Requesty list a price ($0 = free); NVIDIA and Groq (free plan) are free throughout;
  Google Gemma is free only, Gemini models are free while the Google project has no billing; Mistral models
  are free only on the free plan (the test shows which ones your key can use).
- tools: read from the list where the provider says (OpenRouter, Requesty, Groq, Mistral).
- every free candidate gets one tiny test request with the app's tools (two at a time). Models that fail drop
  out. Results are kept in `state/model_checks.json` for a week (a failure for a day). Testing stops when the
  provider says its daily free limit is used up (OpenRouter: 50 free requests a day without credits).

### When credits run out: backups and the handover file

When the planner's or coder's provider refuses or fails (daily quota used up, plan limit hit, overloaded, key refused, model gone), the next free model you have a key for takes over and carries on with the same request. OpenCode Zen needs no key. One key per provider: several accounts at one provider are against their terms.

- **Handover file** (`state/handover.md`, copies in `state/archive`): the request, what is done, files changed, check results, PLAN.md, git changes and the conversation so far. The app writes it from its own log, so it also works when the old model is already cut off. The new planner gets it in its briefing; a new coder gets a short version plus the same PLAN.md.
- **Notes with the last credits**: only Claude (percent of the 5-hour and weekly limit) and OpenRouter (free requests left today) say how much is left. At 90% (Claude) or 80% (OpenRouter) the app asks the planner once for handover notes, which go into the file. Other providers give no warning; they are noticed when they refuse.
- **Popups**: nearly used up, used up, a backup took over, back on your model. **Switch now** moves on right away.
- **Coming back**: the model you chose in Settings returns at the start of a request once its credits have reset.
- **Settings > Backups**: turn automatic switching off (then the popup asks), untick models, change the order, see what is out and until when. A coder on your own GPU is never swapped for a cloud model, and the paid Claude plan is never used as a backup unless it was your own choice.

### Keeping cloud tokens low (free tiers such as Groq)

A cloud API has no memory: every tool call sends the whole conversation again. So the app keeps each call small:

- **Lean briefing:** Brain.md and STATE.md are shortened to 6k characters (only the newest 20 log entries, then the middle is cut), CLAUDE.md at 8k, memory notes at 2.5k. The
  old PLAN.md is left out, so the planner does not go hunting for whether earlier work is finished.
- **Short history:** earlier turns are sent as what was said only (no tool calls or file contents). In the
  current turn, only the last 3 tool results are sent in full; older ones shrink to a short stub.
- **Budget per turn:** at most 15 tool steps (`planner.max_steps`) and about 60k input tokens
  (`planner.turn_budget` in config.json). Then the planner gets one last call without tools and must answer.
- **Limits:** if the provider says a request is too large (HTTP 413), it is sent again with less history. If it
  hits a per-minute rate limit, the app waits the time the provider asks for and tries again. A daily limit stops the run.
- **No re-checking:** the planner is told to trust its own edits (no git diff, search or re-read to confirm them).
  The acceptance check has to build, compile or test the project. A check that only searches for the new text
  is refused.
- **`HANDOFF: check`:** for a small edit the planner makes itself (like a version number), it writes only the
  build command under `## Acceptance check` in PLAN.md and ends with `HANDOFF: check`. The app runs that command
  itself (cmd /c in the project root, at most 3 times per request) and sends back the exit code and the last
  lines of output. That costs no local-model time and no tokens.

## Project tabs: two projects at once

The strip at the top holds one tab per project. **+** opens another project (one you used before, or any folder) in a new tab, up to 4. Each tab is a full copy of the app with its own thread, planner conversation, PLAN.md, coder run, Stop button and history, so both can work at the same time. A dot on a tab pulses while its run is going and stays lit when it finished while you were on another tab. Closing a tab stops its run and archives its thread; the open tabs come back when the app restarts.

Settings (planner, coder, backups, appearance) are shared by all tabs, and saving a new planner or coder stops every tab's run. Free-plan rate limits are shared too, so two runs reach them sooner. A coder on your own GPU serves one request at a time, so two local runs take turns. The same folder cannot be open in two tabs.

## Stream = notifications

The right side floats over the hall. In **Stream**, each event (your message, the planner's reply, each tool
call, the handoff, Inkling's run, new knowledge, errors) pops in as a see-through notification and fades out
10 seconds after its last update. A card stays while it is still updating, while you hover it, or while it is
open. Click a card to open or close its details; × dismisses it. **History** shows every card of the thread
(scrollable). **Brain** and **PLAN.md** open as glass drawers; click them again to close.

### What opening it does

A boot screen shows each system coming online:

| System | What happens |
|---|---|
| Orchestrator server | starts on 127.0.0.1 |
| Planner | Claude: checks the CLI is signed in (`claude auth status`). Cloud AI: checks the key and that the model exists (`/models`) |
| Local coder (Inkling) | depends on the mode (see *The local coder* below): **Run it here** starts llama-server with the .gguf and waits until the model is in the GPU (about 15-35 s); **Atomic Chat** starts the app if its API is down; **My own server** only checks that it answers |
| OpenCode | checks `opencode` is on PATH |
| offload.ps1 | checks the script exists |
| Project folder | checks it exists (it does not have to be a git repo) |

When all are green the screen fades out. If something fails it stays up with the fix (for example "run claude, then /login"), plus **Planner settings**, **Retry** and **Continue anyway**.

### One-time: sign in the Claude CLI (only for the Claude planner)

The app runs the Claude Code CLI headless (`claude.exe -p`), which needs its own sign-in.
Open a terminal and run `claude`, then type `/login` and finish the sign-in in the browser.
Check with `claude auth status` (should say `"loggedIn": true`).

You do not need the Claude desktop app: the planner talks to Claude only through the `claude` CLI.

## The local coder (no Atomic Chat needed)

What you type in Settings stays while you switch tabs, and is saved when you close it (**Done**, Esc or a click outside). **Discard changes** closes without saving.

Settings (gear, or click the Inkling pill) has a second page, **Local coder**, with four modes:

- **Run it here** (default): the app starts `llama-server.exe` itself with a `.gguf` model and stops it when the app closes. It finds the llama-server build and the models Atomic Chat downloaded, so Inkling works with Atomic Chat closed. Any other llama-server build or `.gguf` works too: pick the files, the port, the context size and (optionally) your own flags. If something already serves a model on that port, the app uses it instead of starting a second copy.
- **My own server**: any OpenAI-compatible server you run (Ollama `http://127.0.0.1:11434/v1`, LM Studio `http://127.0.0.1:1234/v1`, vLLM, …). **Load list** shows its models; pick one.
- **Atomic Chat**: the old way; the app starts Atomic Chat if its API is down.
- **Cloud AI**: the coder runs on a cloud provider instead of your GPU (NVIDIA, Groq, OpenRouter, Google, Requesty, … or a custom OpenAI-compatible URL). It is always a **separate** AI from the planner: the same provider and model as the planner is refused (in both Settings pages, at boot and before a run), the planner's model is left out of **Load list**, and the form starts on another provider you have a key for. Same provider with a different model is fine. Pick the provider and paste its API key; keys are kept once per provider and shared with the planner, so a key you already saved for the planner works here too (the Custom provider keeps its own). **Load list** shows only that provider's free models that take tool calls (the coder edits files through tools); **Test** sends one tiny request with tools. The key never goes into `state/opencode.json`: OpenCode reads it from the `TOKEN_ORCH_CODER_KEY` environment variable the app sets, and offload.ps1 gets `-NoModelCheck` instead of waiting for a local server. llama-server is stopped while the coder is in the cloud, and the speed meter (which reads llama-server) is off.

Name and colour are yours too: the node, the pill and the stream use them. **Test** sends a one-word prompt to the model. OpenCode reaches the model through `state/opencode.json` (a provider called `tolocal`, passed with `OPENCODE_CONFIG`; it is merged with your own OpenCode config), and offload.ps1 gets `-Model`, `-Api` and `-NoAutostart`. llama-server's output goes to `state/llama-server.log`.

## The planner already knows the project

Every planner conversation starts with a **project briefing** the app builds: `Brain.md` and `STATE.md`, the project instructions (`CLAUDE.md` for cloud models, since Claude Code loads it by itself; `AGENTS.md` and `README.md`, or only their heading outline with line numbers when they are big), Claude's memory notes for the project, a file map (one line per folder), the git branch, recent commits and uncommitted changes, the previous PLAN.md and which local coder is set up. The working procedure comes with it: any change bigger than a line or two goes to the local coder without asking (write PLAN.md from the template, set STATE.md's current task, end with `HANDOFF: offload`), then review and keep Brain.md and STATE.md up to date. So you can type the request straight away, with no "read the markdown files first" preamble.

When the app opens (and after switching the planner or the project) a card shows what the planner was briefed on, and the graph plays the briefing flowing into the planner. Claude gets the briefing with `--append-system-prompt-file`; a cloud model gets it in its system message.

## Playing a game while the coder works

The coder's test runs can use every CPU core for minutes, which makes a game stutter. So the coder, offload.ps1 and the acceptance checks run at below-normal priority, and on a CPU with efficiency cores only on those (`background.py`). Checks take longer that way; `"coder_background": false` in config.json gives them the whole CPU again. The planner and a local model server (llama-server) are not limited. The window draws at most 144 frames a second, and 10 while another window has the focus.

## Small conversations, and what they save

A long conversation is sent again with every step, so the app keeps it small, whichever planner is active (`context_budget.py`):

- **Only what changed:** the briefing is given once, when a conversation starts, and then stays the same to the letter. Later messages carry only its changed lines (not with Claude Code, see below). That keeps the provider's cache of the conversation valid.
- **Fresh starts:** when a task is finished (something changed, the checks passed, the planner is not waiting for your answer), or a question that changed nothing was answered and an hour has passed) and the conversation has grown big, your next request starts a new one with a recap of the last four requests. The Stream and History keep everything. With Claude Code only after an hour's break (its cache has expired then, so a new start is cheaper at once), when the conversation grew by 15k tokens or more. Other planners: at 80k. Your own numbers in `fresh_context` in config.json win. It does not happen after every task because a fresh start has a price of its own: the briefing is read, and cached, again.
- **A heads-up:** when a task is done and the conversation has reached 120k tokens (`notify` in `fresh_context`, 0 turns it off), a notification says a fresh start would likely pay off, with a **Start fresh** button. It appears once per conversation and changes nothing by itself.
- **Claude Code only (automatic):** a new conversation starts with just the tools the permission rules allow (the app's `allowed_tools` plus your own Claude settings), without other tools, the skill list and MCP servers: about 11k tokens less with every step. What costs Claude extra is off while it is the planner, and on again with any other: briefing updates, and fresh starts in the middle of the work. The Savings tab can allow them for Claude too (what Claude wrote itself is still not sent back to it, and it starts fresh once carrying the conversation has cost as much as a new start).
- **Fewer steps:** every step reads the whole conversation again. So the planner types its plan into the reply and the app saves it as PLAN.md (on for Claude, off for other planners), and the app itself sets and clears the "Current task:" line in STATE.md. That is one step less per plan and one per finished run.
- **Cloud API planner:** a text attachment is sent for the request it came with, not for ever; file contents the planner wrote and long app messages shrink once they are old. What you are asking right now is never dropped, however long the turn gets.

The **Savings** tab shows what this does: what the planner's turns really used, next to an estimate of the same turns done the old way, in dollars at API prices (Claude, or a cloud model with prices in Settings) and in tokens, by cause and by request. Every setting has its own switch there, which counts from the next message on (the smaller Claude start: from the next new conversation). Claude Code and the other planners each have their own set (`savers` in config.json), so switching the planner switches the settings too. The numbers are kept in `state/savings.jsonl`.

## Watching a request

- **Steps**: numbered lines above the prompt say what is happening in words: *You → Orchestrator*, *Orchestrator attaches the briefing → planner*, *planner reads `build.py`*, *`build.py` → planner: 12k chars*, *handoff*, *Inkling edits `build.py` (-3 +12 lines)*, *Check: PASS*, *summary → planner*, *answer → You*.
- **Thought bubbles** over the planner and under Inkling show what each is thinking, writing or doing right now.
- **Packets** fly for every read and write: the agent asks a file, the contents come back. Inkling's reads, edits, commands and thinking come from `opencode run --format json` and are written out as readable lines (`| Read path (lines a-b of n)`, `| Edit path (-x +y lines)` with a short diff, `| Bash cmd (exit n)`, `> thinks:`, `> says:`), in the Inkling card and in `PLAN.log.md`. After each agent pass offload.ps1 also prints how much each file changed.
- **Live view of the local coder**: the Inkling card shows what the model is doing *while* it works, not only after each step: a meter (*reading the prompt 32% · 420 tok/s*, then *generating · 264 tokens · 24 tok/s*) and a pane that streams its thinking and its reply word by word, plus each file read, edit and command the moment it starts. This comes from OpenCode's own event stream: the app keeps one `opencode serve` running (warmed up at start) and offload.ps1 attaches to it with `-Attach`, so it is the same agent run, just visible. The meter reads llama-server's `/slots` and its log. Set `"live_coder": false` in `config.json` to turn it off. **Stop** also aborts the session inside `opencode serve`.
- **GPU and CPU**: Inkling is a mixture-of-experts model (128 experts, 8 used per token) in a 15 GB file, more than a 16 GB card can hold next to Windows and other programs. llama-server's `--fit` keeps the attention layers and as much as fits on the GPU and puts the rest of the experts in system memory, which costs little because only 8 experts run per token. Forcing everything onto the GPU would overflow it and be far slower. A smaller **Context** in Settings → Local coder frees GPU memory for more experts (faster) at the cost of how much the model can read at once.
- **Slow-model warning**: if the model crawls (for example under 25 tok/s reading the prompt), a card says so, with the GPU memory in use and which other programs hold the most of it. The usual cause is the GPU running out of memory, so the model gets swapped in and out of system memory and runs 100 times slower. llama-server now leaves 2 GB of GPU memory free (`--fit-target 2048`; Atomic Chat used 0, which is why a browser or the app's own window could choke it).
- **Progress bar** on the prompt box: 50% when the plan is handed off, 80% when the check runs, 100% when the answer is back.
- **Sounds** (speaker button to mute): sent, briefing, thinking, file reads and writes, halfway (handoff), local coder starting, check, pass/fail, new knowledge, done, error.
- **The answer** stays open in the stream until you close it, at full length; **⤢** opens it in a big reader.

## Attach files and pictures

Click the paperclip in the prompt box, drop files anywhere on the window, or paste a picture into the prompt. Each file uploads at once and shows as a chip above the prompt (× removes it). It goes to the planner with your next message, and you can send attachments with no text at all. Limits: 10 files a message, 25 MB a file. The You card shows thumbnails of the pictures and links to the files.

- **Claude:** files are saved in `state/uploads/` (outside the project, so nothing lands in git). Claude gets their paths and opens them with its Read tool, which shows pictures and PDFs. Each read appears on the graph as a tool card.
- **Cloud models:** pictures (PNG, JPEG, GIF, WebP) are sent as images, so pick a model that accepts images. Text and code files are sent as text, and other file types are only named. A picture costs tokens once: later turns get a short note instead of the image.
- Uploads older than 14 days are deleted when the app starts. Uploaded files are served back for preview only. Anything that isn't a plain picture downloads instead of opening, so an attached web page can never run inside the app.

## Talk instead of typing (dictation)

Hold **Ctrl+Space** and talk, then let go. Or click the mic in the prompt box to start, and click it again to stop. **Esc** cancels. The text goes into the prompt at the cursor, so you can fix it before you send it. The mic's ring grows with your voice while it listens.

- It uses Groq's free Whisper (`whisper-large-v3-turbo`), so your GPU is left alone. It uses the same Groq key as the planner and coder settings (or `GROQ_API_KEY`). Get one free at console.groq.com/keys. If you never add a card to the Groq account, nothing can be charged: past the free daily limit (about 8 hours of audio), Groq refuses until the limit resets, and the app tells you so.
- Clips with no speech aren't sent, because Whisper makes up words for silence and every clip counts against the free limit.
- The recording leaves your machine and goes to Groq.
- `config.json` > `dictation`: `model`, and `language` (`""` detects the language; `"en"` is a little faster and makes fewer mistakes when you only speak English).
- If Windows blocks the microphone, allow it in Settings > Privacy & security > Microphone, including "Let desktop apps access your microphone".

## Setting up a project's brain

The brain is the set of short files the planner and Inkling read before every task: `Brain.md` and `STATE.md` (the `brain_files` list in `config.json`). If the open project lacks them (missing or empty), the startup check shows a warning, and a card in Stream asks whether the active planner (Claude or your cloud model, by name) should create them. Tick the files you want, including an optional `CLAUDE.md` with the offload protocol when the project has none, and click **Create with ...**. The planner looks around the project briefly and writes the files itself, with no PLAN.md and no handoff, and you watch the brain fill up live.

**Not now** stops the question for that project. The Brain drawer keeps a **Create with ...** button for later. The app only ever asks the planner for files that are missing; it never overwrites one that has content.

## Tasks = work started outside the app

The **Tasks** drawer (top right, next to PLAN.md) shows work that was *not* started from Token Orchestrator. It only watches; it never controls or changes that work.

- **Claude Code sessions** from the desktop app, the CLI or an IDE. The app tails their transcripts in `~/.claude/projects/` and lists each session with its title, project, model and state (working or idle), plus the tool it is running right now. Click a session to open its live feed of prompts, replies, tool calls and results. Sessions this app started itself are left out.
- **offload.ps1 runs** started elsewhere, for example by a Claude Code session following the offload protocol. A run is noticed when a session calls `offload.ps1`, when `PLAN.log.md` starts over in a known project, and it ends when the process exits. The drawer shows its current phase and the `PLAN.log.md` tail.

On the graph, each outside session is a small node with a dashed ring in the top left. It glows and sparks as the session works, and fires packets at file neurons when it touches files in the project you have open. While an outside offload run is going, the Inkling node shows **outside run** and a notification card streams its log. A new prompt in an outside session, or a session finishing its turn, also pops up as a notification tagged *outside*. The **watch** switch in the drawer turns all of this off (`watch_outside` in `config.json`). Quiet sessions drop off after `outside_idle_min` minutes (default 20).

## How a request flows

1. You type a prompt. The server starts `claude.exe -p --output-format stream-json` in the project folder
   (resuming the thread's session, so follow-ups keep context).
2. Claude follows the project's CLAUDE.md protocol. To hand work off it writes `PLAN.md` and ends its reply
   with the line `HANDOFF: offload`. Claude never runs offload.ps1 itself (a headless tool call would time out
   on a long local run and hide its output).
3. The server runs `offload.ps1 -Project <folder>` and streams its output line by line. It also polls `git`
   every 2.5 s, so every file the local model changes shows up live.
4. The offload summary (plus the tail of `PLAN.log.md` on failure) goes back to Claude as a
   `[Token Orchestrator]` message. Claude reviews and reports, or re-plans once.
   At most `max_offload_runs` (default 2) offload runs per request, as the protocol says.
   **The acceptance check** is the first line under `## Acceptance check` in PLAN.md. offload.ps1 saves it as `.git\offload-check.cmd` and runs it with `cmd` in the project folder; the local model runs the same script, whatever its shell is, so both see the same result. Write it in cmd syntax (`set NAME=value&& cmd1 && cmd2`, `%TEMP%`), not bash (`NAME=value cmd`, `$TMP`) or `powershell -Command "..."`. Before a handoff the app checks the line for those mistakes and sends the plan back to the planner once if it finds one. If the check command still cannot run (a shell syntax error, a command or file not found), offload.ps1 stops after the first check with exit 6 instead of spending repair attempts on it.
5. Small fixes (1-2 lines) Claude may make directly. If Claude needs answers it asks and stops; your reply continues the same session.

## What Claude may do (allowlist)

Headless Claude has no one to click Allow, so it runs with `--permission-mode default` and only these tools
(`allowed_tools` in `config.json`):

- `Read`, `Grep`, `Glob`, `LS` (any file)
- `Edit(./**)`, `Write(./**)` (inside the project folder only)
- `Bash(git status:*)`, `Bash(git diff:*)`, `Bash(git log:*)`, `Bash(git ls-files:*)`

Claude Code also lets plainly read-only shell commands through on its own (for example `echo`, `git status` in PowerShell).
Anything that changes something outside those rules (for example `mkdir`, installs, deletes) is refused, and refusals show in the stream
as a failed tool card and, at the end of the turn, a red "blocked by the allowlist" card.

## Files

| File | What |
|---|---|
| `server.py` | Standard-library server: runs the planner and offload.ps1, watches the brain files, streams events (SSE) |
| `tabs.py` | Project tabs: which tab a request and its threads belong to |
| `static/tabs.html` | The tab strip; each tab is a frame showing the app |
| `state/tabs.json`, `state/tabs/<n>/` | The open tabs, and the thread and conversation files of tabs 2-4 (tab 1 uses `state/` as before) |
| `fallback.py` | Backup models: failure types, who is out until when, backup order, the handover file |
| `background.py` | Runs the coder and checks at low priority on the efficiency cores |
| `context_budget.py` | Keeps planner conversations small (briefing changes, history, fresh starts) and the savings ledger |
| `tests/` | `python -m unittest discover tests` |
| `uploads.py` | Attachments: storage in `state/uploads/`, and how each planner gets them |
| `outside.py` | Read-only watcher for Claude Code sessions and offload runs started outside the app (Tasks drawer) |
| `cloud_planner.py` | Cloud planner: provider presets, the sandboxed project tools, streaming OpenAI-compatible client |
| `local_llm.py` | The local coder: runs llama-server (or uses Atomic Chat / your own server), writes `state/opencode.json` |
| `live_coder.py` | Live view of the local coder: the app's `opencode serve`, its event stream, and the speed meter |
| `static/index.html`, `style.css`, `app.js` | The UI: canvas neural network + stream, brain and plan panels |
| `static/solar.js`, `planets.js`, `mission.js` | The 3D solar system view, its planets, and Mission Control with its radio link |
| `config.json` | Created on first run: port, claude.exe path, offload.ps1 path, projects, brain files, allowlist, `planner`, `local` (the local coder) |
| `state/context/claude_briefing.md` | The latest briefing handed to Claude (the cloud planner gets the same text in its system message) |
| `state/opencode.json`, `state/llama-server.log`, `state/opencode-serve.log` | OpenCode's provider for the local coder, llama-server's output, and the live-view server's output |
| `state/secrets.json` | API keys saved in Settings (local only; `state/` is git-ignored) |
| `state/context_state.json`, `state/savings.jsonl` | The briefing the current conversation was given and its recaps; what each planner turn used and saved |
| `state/cloud_history.json` | The cloud planner's conversation for the current thread |
| `state/app_sessions.json` | Claude session ids this app started, so Tasks can leave them out |
| `state/thread.jsonl` | The current thread's events (reload the page and everything replays) |
| `state/archive/` | Earlier threads (**NEW THREAD** archives the current one) |
| `desktop/main.js`, `desktop/preload.js`, `desktop/package.json` | The desktop window (Electron): starts the server, shows the app, stops the server on close |
| `install.ps1` | One-time setup: checks, icon, Desktop and Start menu shortcuts |
| `start.ps1`, `Token Orchestrator.cmd` | Launchers (`start.ps1` finds Python 3.10+ and keeps the window open on errors) |
| `assets/icon.ico`, `tools/make_icon.py` | App icon and the script that draws it |

## Notes

- Saving the planner or the local coder while a request runs stops that request first; the change applies right away (no restart).
- One run at a time per tab. **Stop** kills the planner (Claude's process, or the cloud request) or the offload run (whole process tree).
- A tab keeps its folder (planner conversations are tied to it); to work in another one, open it with **+**. The project does not have to be a git repo: without one, offload.ps1 tracks changes in a private snapshot under `offload\state\shadow` and adds nothing to the project.
- The server only listens on 127.0.0.1 and rejects POSTs without its own header, so other websites can't drive it.
- Local token counts are estimates (characters / 4); Claude's come from the CLI's usage report; a cloud planner's come from the provider (shown with ≈ when the provider sends none).
- **API ≈ cost** for Claude is what those turns would cost on the API; for a cloud planner it uses the prices you set in Settings. On a Pro subscription you are not charged it; the turns use your plan's usage limits (shared with claude.ai and the desktop app).
- The Claude CLI must be signed in once (`claude`, then `/login`). `config.json` points straight at `claude.exe`, so it works even if `claude` isn't on PATH.

## Look

- Two views, in Settings > Appearance: the **Classic graph** described below, and the **Solar system**, a 3D view with its own black-and-white look. Click a planet, the station or Mission Control to fly to it.
- Warm plaster-and-ink palette with Geist / Geist Mono type, and a short 3D marble hallway that fills the whole window (CSS perspective: tiled floor with a runner, coffered ceiling, columns, a lit doorway at the end). The network stands on a marble pedestal partway down the hall, under a spotlight. Resize the window and the hall and pedestal re-fit. The graph keeps its own node colours.
- Two moods: **Hall** (warm dark, default) and **Plaster** (light). Switch with the ☀ button in the header; the choice is remembered in the browser.
- The marble is generated in the page (SVG noise), so there are no image files. No statue art is included; drop in your own image if you want one.
- The approved mock-up is `design/marble-preview.html`.
