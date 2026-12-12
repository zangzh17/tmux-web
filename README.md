# tmux-web

Open the site (desktop or phone) -> create a named tmux session or tap an existing one to attach. The pencil on a list card
renames that session (a dialog; the same rules and request as renaming from inside it), **Close** ends it after a confirmation.
Returning to the list removes the terminal iframe and detaches that browser client. Closing the terminal page also
disconnects it (the ttyd ping handles abrupt network loss). The tmux session keeps running.
Inside a session, tap its title to edit the name; Enter or blur saves automatically, and Escape cancels.
**Read** (book icon) opens a read-only reading view with native scrolling, wrapping and text selection; the live terminal
keeps running underneath. **Export** (next to it, the box-and-arrow icon) offers **Plain text** (an editable copy of the text, below)
and **View a file** (a file of this machine, rendered; below). On a phone the
header buttons are icons only and always stay on one row (when they do not fit, the row scrolls sideways and fades at the edge
that has more; on a phone the rarely used A−, A+ and Close come last); the toolbar of the view is icons too: Files, Scratch,
Export, Aa, Refresh, which scroll the same way, and **Done** (a word, so it is not taken for the session's Close), which never scrolls
away. It exists because the live terminal has no usable history for Claude Code (it runs on tmux's
alternate screen, so `history_size` is 0, and it draws at the width it had when it printed).

**Opening a session that runs Claude, Gemini or Codex starts in this view**, with Render on: the page checks the foreground command (and, failing
that, whether the pane has a transcript) every time it is opened, and opens the conversation by itself. **Done** returns to the
terminal and it stays there until the page is opened again; a plain shell opens in the terminal as before.

* **Codex** starts from the terminal commands menu or by typing `codex`. Read renders user messages, Markdown replies,
  code, links and folded tool calls. The card shows the last reported context size. A visible cursor at the empty
  prompt is required for normal sends. Use Screen & keys for menus. The card menu supports Stash, Resume, Fork
  and switching agents. The Ask side panel uses Claude by default or Gemini, with a copy of the conversation.
  The API looks for an open rollout under `~/.codex/sessions`. When the CLI shares an app-server, it matches the pane
  title and working directory to one unarchived thread in `state_5.sqlite`. Until it has a unique match, Read shows the
  current screen and conversation operations are unavailable. Use `/rename` to disambiguate identical thread titles.
  `TMUX_WEB_CODEX_HOME` overrides `CODEX_HOME`. `TMUX_WEB_CODEX_BIN` selects the CLI for quota, resume, fork and handoff.
* The **Codex** usage tab shows the plan, remaining percentages and reset times. Star the tab to put its rings in
  the header. While the panel is polled the API checks `account/rateLimits/read` through `codex app-server` at most
  once every two minutes. If unavailable it labels the latest saved quota from recent rollouts with its timestamp.
  The account may report only a weekly window. The same usage permissions apply to all three providers.
* In a pane running Claude Code (`pane_current_command` matches `TMUX_WEB_CLAUDE_COMMAND`) it shows the **conversation**,
  rebuilt from **that pane's own** transcript file: Claude Code records every running instance in `~/.claude/sessions/<pid>.json`
  (its current `sessionId`, which follows `/clear` and `--resume`, and `tmux: "<session>:<window id>.<pane id>"`), and the pane's
  conversation is `~/.claude/projects/<cwd with non-alphanumerics as "-">/<sessionId>.jsonl`. (Taking "the newest file in the
  directory" instead made two Claude panes in one directory show each other's conversation.) A record only counts when its process
  runs under this pane, and a pane whose conversation has no file yet (Claude Code writes it with the first message: a new session, or right after
  `/clear`) shows it empty, with the message box, rather than someone else's; a Claude that keeps
  no such record falls back to the newest file of the directory:
  your messages as bubbles with their time, Claude's replies rendered as Markdown (code highlighting, LaTeX math, tables),
  and consecutive tool calls/results folded into one `N steps · Bash ×2 · Read` capsule (red if a result failed; expand for
  the command and a folded result). Slash commands, `/compact` summaries and interruptions get their own small markers.
  It opens at the newest message; scroll up to load earlier ones (150 at a time); new ones come by themselves, and **Refresh**
  loads the newest page again (what closing and reopening the view did).
  **Files mentioned become links**: inline code that looks like a path (`src/app.js:42`, `README.md`, `~/x/y.html`), absolute or
  `~/` paths in the text, `file://` and relative Markdown links. The page asks which of them are files here
  (`POST /api/files/check`, relative ones against the session's folder, cached for the page) and only those turn into links:
  Markdown, HTML, text and code, JSON, CSV, images, SVG, video and audio open in the viewer (rendered; a `:42` line is marked),
  documents, PDFs, archives and anything else download at once (a small ↓ after the name), a folder opens in Files. **Mermaid**
  code blocks are drawn as diagrams (`vendor/mermaid-12.4.1.min.js`, loaded the first time one is on screen; **Source** shows
  the code again), here, in the Ask panel and in Markdown files in the viewer.
  **It keeps up by itself**: every request of the view has a 15 s limit (a request that never came back, as happens to a phone
  back from the background, used to hold every later poll until the view was opened again); polling never stops on its own (an
  error or a 404 only slows it, a watchdog restarts a poll that is stuck, coming back to the page or back online looks at once);
  each poll asks from the last item it holds and starts afresh if that item comes back different; and while text is selected
  the news is fetched but laid out only once the selection is gone (laying out takes a selection away), with **↓ New messages**
  meanwhile. A resync or a stuck poll is written to the API's log (`page note … read resync` / `read poll stuck`).
  A message written down a little differently from how it was sent (a pasted image path becomes `[Image #1]`) still counts as
  arrived, rather than ending as *Not in the conversation*.
  **Render** is on every time Read opens; **View: Rendered** in the Aa panel switches Markdown/math/highlighting off for the view
  that is open (it used to be an eye button in the toolbar, too easily taken for the way out).
* **Plain text** (Export on the terminal page's header and in the Read view's toolbar; Copy in the scratch terminal) opens a sheet like the
  scratch terminal's with an editable text box: change, cut and select freely, then **Copy selection** or **Copy all**; nothing
  typed there reaches a terminal, and the key bar is off while it is open. The text comes from the **Terminal** (tmux's scrollback,
  up to 5000 lines; a Claude session's is just its screen), the **Conversation** (Claude's, as plain text: your messages and
  Claude's replies exactly as written, speaker lines `You · 14:02` / `Claude`, tool calls as one `[Bash] command` line each,
  failed tool results as `✗ first line`, the newest 500 entries) or the **Scratch** terminal; it opens on the conversation in a
  Claude session and in the Read view. Wrap (long lines), Reload (the text again, edits gone), taller/shorter.
  On a phone or tablet it opens read-only, so a long-press selects without the keyboard coming up and taking half the screen;
  **Edit** (pencil) makes it editable. On a phone it fills the whole screen (above the header and the key bar).
  In a pane that is not Claude it shows the tmux scrollback, as Read does.
* **You can answer from here.** In a Claude conversation a message box sits under the text. On a computer Enter sends and
  Shift+Enter starts a new line; on a phone Enter is a new line and **Send** sends. On a phone, while you write (the box focused,
  or not empty) the box takes the whole width and its buttons move to a row under it. The box grows with the text up to what the
  keyboard leaves (the heading, open panels and a strip of the conversation stay), and the line with the caret stays in view.
  A message not yet sent is kept in the browser per session until it is sent (or for 14 days): Done, going back to the list or
  a reload (a phone after switching apps) brings it back in the box.
  The ⤢ button opens a **full-screen editor**: only the message, under one bar with **Conversation** (back, the message kept, at
  the place you were reading), the character count, Upload and Send; sending from it goes back to the conversation at the end.
  Esc on a keyboard leaves the editor first. Your message shows dimmed
  ("Sending…") until Claude's transcript has it, and the answer streams in by itself (the view polls every 1–2.5 s while it is
  open and the tab is visible). While Claude is running a one-line **Working…** row shows with **Stop** (sends Esc) and
  **Screen** (opens Screen & keys; on narrow phones the row drops the words "Claude is" so it never wraps). If you have scrolled
  up to read, new messages do not move you; a **↓ New messages** button appears instead, and nothing updates while you have
  text selected. The terminal button next to the box opens **Screen & keys**: the pane's current screen plus Esc, ↑, ↓, Enter,
  1, 2, 3, y, n, Tab, Shift+Tab and Clear, for permission prompts and menus that need a key rather than text. It opens by
  itself when Claude asks for permission ("Do you want to proceed?"), and after a slash command that only draws on the
  terminal (like `/cost`; such commands are not written to the transcript). If Claude exits, the box says so; **Refresh**
  checks again. After **Stop** Claude Code puts the interrupted prompt back in its input box; the next message you send
  replaces it rather than being glued onto it.
* In any other pane it shows the tmux scrollback (up to 2000 lines, wrapped lines joined); if that is unavailable, the
  current screen as xterm.js has it.
* Copying is native: long-press text on a phone, adjust the handles and choose Copy; drag and Ctrl/Cmd+C on a computer.
  There are no Copy buttons under the text. Code blocks have their own **Copy** button. Loading and error messages show in
  a thin line under the heading only while there is something to say.
  The keyboard stays hidden in this view. Tap **Done** to return, then tap the terminal when you want to type.
On desktop, hold **Shift** while dragging to select terminal text (**Option** on Mac), then
use **Ctrl/Cmd+C** (or the editable **Copy** sheet). With no text selected, Ctrl+C still interrupts
the running program. Right-click opens one local **Copy / Paste / Select all** menu; it does not
also open a tmux menu. Clipboard buttons use the browser clipboard, with a native-copy fallback.
Above the session list, **− n +** sets how many preview lines each card shows (0, 1, 2, 3, 5, 7, 10, 15, 20, 30 or 50; the middle
button hides the previews or brings them back). The default is 7, and the choice is remembered per browser. The API supplies up
to the last 50 nonempty output lines, including recent scrollback when the terminal is short. Long lines are truncated within
each card so they cannot expand the page past the screen width; a faded top line means there is more above.
A Claude session's card shows how full its conversation is (a small bar: amber from 50 %, red from 80 %; hover for the tokens).
The two rings in the header are what is left of the account's Claude **5-hour** and **weekly** limits. They open a panel with each
window from its start to its reset: the usage so far, an even pace (the faint diagonal) and where the pace so far leads, with
when it runs out if that comes before the reset. The panel starts open on a wide screen and closed on a phone; tapping the
rings opens or closes it, and that choice is remembered per device kind.
**Spend.** What Claude's work would cost at API list prices, from the token counts of every answer in the transcripts on this
machine (subagents included). Each Claude session's card shows its conversation's **total** and the **last 2 hours**, each with
the share of the weekly limit it comes to (`≈3.7% wk`), and a sparkline of its last 24 hours in half hours (the last two hours
in full color). The header pill shows the last two hours next to the rings, and the panel gets a **Spend** card: the week so far
(since the weekly window opened) and the last 2 hours, each as a share of the week, what **1 % of the week** costs, a stacked
bar chart of the last **24 h** (half hours) or **7 d** (4-hour steps of the browser's clock) by conversation (the range's five
biggest in their colors, a color staying with its conversation; the rest grey; hover, tap or the arrow keys for a bar's
numbers), the same as a list (a conversation open in a tmux session goes by the session's name and says `open`; untitled
`claude -p` runs count together per directory), and what the money went on (cache reads, cache writes, output, input; models).
The share of the week is measured, not guessed: between consecutive answers of the usage API in the same weekly window, the
rise of the weekly percentage against what was spent here meanwhile, over the 8 days kept. Use of the same Claude login
elsewhere (claude.ai, another computer) raises the percentage without a cost here, so the shares then read a little high.
**Gemini.** Sessions running Gemini through the Antigravity CLI (`agy`, `TMUX_WEB_GEMINI_COMMAND`, default
`^(?:agy|antigravity|gemini)$`) get the same treatment as Claude's, counted apart from it. The list mixes every kind of session;
a card carries a **Claude** (clay) or **Gemini** (blue to violet) mark and a stripe of that color, and once the list holds more
than one kind a segmented filter (**All · Claude · Gemini · Terminal**, with counts, remembered per browser) narrows it. A Gemini
card shows its context (of a 1M window) and its spend at Google's API list prices (Neon $3/$15, cached $0.15 per million;
Hydrogen half that; Argon $2/$10, doubling on 2026-12-01; 3.8 Flash $0.75/$3.75; thinking billed as output; anything unknown
as Neon), without a share of a limit. The Gemini tab's **Limits** card shows agy's own `/usage` panel: the Gemini models' **weekly** and **5-hour** limits (a ring of
what is left and when it refreshes; agy's other group, Claude and GPT models, only once it has been used). Google's public quota
API (`v1internal:retrieveUserQuotaSummary`) answers only for that other group on Google AI Ultra, and agy's local language server
wants a CSRF token that lives in its process, so the panel itself is read: a private tmux server (`-L tmux-web-agy-<pid>`, in no
list) runs agy in `TMUX_WEB_AGY_DIR` (default `~/.local/state/tmux-web/agy-usage`, trusted on first use), types `/usage`, parses
the screen and ends agy by its PID (it ignores the hangup). That opens no conversation and asks no model; it takes ~5 s and
~300 MB, at most every 10 minutes and only while a page wants the usage; the answer is kept in `TMUX_WEB_GEMINI_QUOTA`
(`TMUX_WEB_AGY_BIN` names agy). ☆/★ on each tab of the panel makes it the **default**: the panel opens on it and the header pill
shows its rings (Gemini's ✦ 5h / 7d instead of Claude's); kept per person on the server (`/api/prefs` key `usage.default`), so it
is the same on every device. The header
pill adds Gemini's last two hours (✦), and the usage panel gets two tabs, **Claude** (limits and spend, as before) and
**Gemini** (the same spend card: the last 7 days and conversations, the last 2 hours, tokens, the chart and list by
conversation, input / cached input / response / thinking, models). The Read view shows a Gemini conversation in its own cool
theme, with the message box, Working…/Stop and Screen & keys (no Send now, and none of Claude's commands in the commands menu).
How it is read (gemini.mjs): agy keeps one SQLite database per conversation, `~/.gemini/antigravity-cli/conversations/<uuid>.db`
(`TMUX_WEB_GEMINI_DIR`), steps as protobuf (the fields used are listed at the top of gemini.mjs); the pane's agy keeps
`presence/<uuid>.lock` of its conversation open, which names it (failing that, agy's own last conversation per directory).
Only finished steps become items, so the list only grows; a rewound conversation starts over under a new `file`. Spend is indexed
like Claude's, every minute once wanted, in `TMUX_WEB_GEMINI_SPEND` (default `~/.local/state/tmux-web/gemini-spend.json`, numbers
only); the model is a number in agy's records, mapped in gemini.mjs (`TMUX_WEB_GEMINI_MODELS` adds more as JSON). Uses
`node:sqlite` (Node 22.5+), read-only. `GET /api/sessions` gives each session `agent: 'claude' | 'gemini' | null`; the
transcript answers `agent` too; `GET /api/usage` adds `gemini: {ready, quota: {at, error, plan, groups, reading}, weekStart, week, recent, hours, halves, groups, kinds,
models, tokens, conversations}` (null where agy has never run).
The Read view's **Aa** button opens a row with **Size** (A−/A+ or the slider, 80–500 %, scales everything in the text including code and
tool steps) and **Width** (Normal 760 px, Wide 1100 px, Full).
Display preferences (terminal font, Read size and width, and the view a Claude session opens in) are remembered per person
**and device kind** (phone, tablet, desktop: a touch screen whose short side is ≥ 600 CSS px is a tablet, so an iPad and an
iPhone keep their own sizes): in the browser, and on the server (`GET/PUT /api/prefs`, `TMUX_WEB_PREFS`, default
`~/.local/state/tmux-web/prefs.json`, mode 600, only whitelisted keys), so they survive Safari clearing site data and reach
another device of the same kind. A Claude session opens in Read only if Read (or Text) was the last view used; after **Done**
the next one opens in the terminal.
**Paste text** (first in the same dialog as Upload) puts the clipboard's text into the terminal, or into the message box when
opened from there, as a paste (bracketed when the program asked for it, so nothing runs before Enter). It is for phones, where
the terminal's own paste is hard to reach. It reads the clipboard in the tap (`navigator.clipboard.readText()`): iOS Safari then
shows a small **Paste** bubble to tap, Android Chrome asks once for permission, Firefox shows its own Paste item. When the text
does not come (the bubble dismissed, permission refused, no Clipboard API, only an image on the clipboard) a box opens instead:
long-press it, Paste, **Send**. Text pasted into the dialog's paste zone lands in that box too.

**Upload** (header, and the same button left of the Read view's message box) sends files, photos, a whole folder, or what is on
the **clipboard** (an image such as a screenshot, or a file: the Clipboard image button reads it, the browser may ask first; or paste
into the box under it, or anywhere while the dialog is open). An image or file pasted straight into the terminal, the scratch
terminal or the message box is uploaded the same way, and Paste / Add to message puts its path there; a nameless or `image.png`
one is named `clipboard-<date>-<time>.<ext>`. It all goes to
a new folder under `TMUX_WEB_UPLOADS` (default `~/.cache/tmux-web/uploads/<date>-<time>-<hex>/`, mode 700). The page packs the
selection into one tar (a folder keeps its tree; browsers send no empty folders; iOS may not offer folder picking) and sends it in
8 MB pieces (`POST /api/uploads {size}`, `PUT /api/uploads/:id?offset=N`, `POST /api/uploads/:id/done`, `DELETE` cancels), so each
request stays under Cloudflare's body limit and a dropped piece is resent from where the server stands. The server unpacks it with
GNU tar after checking that it holds only plain files and folders with names inside the folder. Then **Paste into terminal**
(bracketed paste, no Enter; Claude Code turns a pasted image path into an attachment) or **Add to message** in Read puts the
shell-quoted paths in, and they are copied to the clipboard (Safari only allows that on a tap: Paste, Copy or Done).
Limits: `TMUX_WEB_UPLOAD_MAX_MB` (4096) per upload, 1 GB of disk kept free; folders are deleted after `TMUX_WEB_UPLOAD_DAYS` (7),
unfinished uploads after a day or an API restart.
When ttyd gives up on its socket and shows "Press ⏎ to Reconnect" (it does after any socket error, which is how iOS reports a
connection dropped while the page was in the background, and after a clean close), the page checks that the session still
exists and presses Enter for it (or loads the terminal again); at most five tries in two minutes. On a phone held sideways, Full
also gives the text the safe-area margin of the edge without the notch (the side is taken from `window.orientation`).
While the page is pinch-zoomed (`visualViewport.scale > 1`) it no longer follows the visual viewport (that resized and moved the
page on every pan step and flickered); keyboard tracking resumes at 1×.
On touch screens, printable characters typed into the live terminal are taken from the browser's `input` event and the
IME's committed text rather than from keydown: iOS's Chinese keyboard reports punctuation as keydown 229 or as the ASCII key
under it, which xterm.js turned into a doubled `，，` or a `,`. Control keys (Enter, Backspace, arrows, Ctrl chords) still go
through xterm. QA: change `20261015-reader-ime` (`qa/ime-qa.mjs`, `qa/reader-fmt.mjs`).
The top-left control of the Read view is **Detach** (back to the session list; the session keeps running); ✕ closes only the view.
The **Close** button on each list card and inside a session opens a confirmation dialog. Confirming ends that entire session,
including its windows and running programs, and returns to the list.

```
browser ─► Cloudflare Access (login) ─► cloudflared tunnel ─► Caddy 127.0.0.1:8890
                                                               ├─ forward_auth ─► server.mjs  (verifies Cf-Access-Jwt-Assertion)
                                                               ├─ /api/*       ─► server.mjs  (tmux session management) [unix socket]
                                                               ├─ /term/*      ─► ttyd        (xterm.js <-> pty)    [unix socket]
                                                               └─ /            ─► public/     (list page + phone-friendly terminal page)
```

* ttyd 1.7.7 (`~/.local/bin/ttyd`) is the terminal engine. `bin/tmux-web-attach` attaches to an *existing*
  session only. `POST /api/sessions` creates a detached session with a validated name (`[A-Za-z0-9][A-Za-z0-9_-]{0,47}`)
  before the browser attaches. `PATCH /api/sessions/:id` renames an existing session; renamed titles
  support Unicode letters/numbers, spaces, `-`, and `_`, up to 48 characters. `DELETE /api/sessions/:id`
  requires explicit `confirmed: true` and ends only that session. Rename and close also require the
  `instance` identity returned by the session API. All mutations require a valid Access JWT,
  JSON, and a matching Origin. No endpoint accepts arbitrary tmux commands; `input` only sends text or an allow-listed key to an agent pane.
* Session links, the terminal connection, rename, and close use immutable tmux session IDs so a rename
  keeps the terminal connected and reconnects correctly. Existing links containing only a name still resolve.
  A server/birth identity also prevents an old tab from changing a new session that reuses an ID.
* ttyd and the API listen on Unix sockets in `$XDG_RUNTIME_DIR/tmux-web` (mode 0700) so other local users
  cannot reach them. Caddy binds loopback only and refuses anything without a valid Access JWT.
* Read-only views (GET only, behind the same Access check): `GET /api/sessions/:id/history?lines=N` returns the pane's
  scrollback; `GET /api/sessions/:id/transcript?before=I&count=N` (or `?after=I`) returns `{id, session, file, total, start, items}`
  for the Claude conversation, where `items` is `[start, start+items.length)` of the append-only item list (indexes never
  change within one `file`; a new file means a new conversation). Item kinds: user, assistant, tool, result, command,
  notice, summary. Tool inputs are cut to 6 lines/400 chars and results to 40 lines/4000 chars. The transcript is parsed
  incrementally and cached per file (only new bytes are read, only up to the last newline; 16 files, LRU), so a 260 MB
  transcript costs about 1.5 s the first time and milliseconds afterwards.
  `TMUX_WEB_CLAUDE_COMMAND` (regex, default `claude`, case-insensitive) says which panes count as Claude;
  `TMUX_WEB_CLAUDE_PROJECTS` overrides `~/.claude/projects`.
* `GET /api/sessions` gives each Claude session `context: {tokens, window, model}` (null otherwise, and with `?preview=0`):
  input + cache read + cache write of the conversation's newest main-chain answer, read from the end of its transcript, against
  a 1M window for the Claude 5 models (`TMUX_WEB_CONTEXT_1M`, a regex on the model id) or anything past 200k, else 200k. Right
  after a compaction it is `{compacted: true}` until Claude answers again.
* `GET /api/usage` returns `{now, at, error, fiveHour: {used, resetsAt}, sevenDay, history: [[time, 5-hour %, weekly %], ...]}`
  for the account's own Claude login: what Claude Code's `/usage` shows, from `api.anthropic.com/api/oauth/usage` with the
  access token in `~/.claude/.credentials.json` (`TMUX_WEB_CLAUDE_CREDENTIALS`). The API asks every 5 minutes, and when a page
  wants it and the last try is over 2 minutes old; it keeps 8 days of answers for the trend in `TMUX_WEB_USAGE` (default
  `~/.local/state/tmux-web/usage.json`, mode 600, no token in it). It never refreshes the login (that would rotate the refresh
  token under Claude Code): while the token is expired, `error` says so and the last answer stands. A 429 pauses it as long as
  `Retry-After` asks (15 minutes without one).
* Spend (see the page section above). Every assistant record's `message.usage` is priced by its model: $ per million tokens
  input/output/cache read, Opus 5.5 4/20/0.20, Sonnet 5.5 2/10/0.10, Fable 5.2 8/40/0.20, Haiku 5.5 0.10/0.50/0.01 (5x past
  100k prompt tokens), older models at their own list prices, anything unknown as Opus 5.5; cache writes are 1.25x input for
  5 minutes and 2x for an hour (`cache_creation.ephemeral_1h_input_tokens`), fast mode doubles it all. An answer is written as
  one line per content block with the same `message.id`: it counts once, with the last line's usage. Transcripts touched in
  the last 8 days (`~/.claude/projects/*/*.jsonl` and `*/<conversation>/subagents/*.jsonl`) are indexed in the background
  every minute: only new bytes are read, only lines containing `"usage":{` or `"aiTitle":"` are parsed (the first index of
  7 GB takes about 13 s), and the index (times, models, costs, titles, directories; no text) is kept in `TMUX_WEB_SPEND`
  (default `~/.local/state/tmux-web/spend.json`, mode 600) so a restart reads only what is new. A session card's own
  conversation is brought up to date when the list asks, so it keeps up with Claude.
  `GET /api/sessions` gives each Claude session `spend: {total, recent, pct: [total, recent] | null, since, step, spark}` (`pct`:
  shares of the weekly limit; `spark`: 48 half hours, the last ending now). `GET /api/usage` adds `spend: {ready, rate:
  {perDollar, pct, cost, from} | null, weekStart, week, recent, pct, hours: {start, step, n}, halves, groups: [{label, sub,
  live, cost, recent, hours: [...], halves: [...]}], kinds: {day, week}, models: {day, week}}`: `hours` are hourly over the
  last 7 days and a bit (the page buckets them by its own clock), `halves` the last 24 hours; `groups` the 24 conversations
  that cost most in the last 7 days and one `{rest: n}` for the others. Who may see what: a conversation open in a session this
  person may not see, or (for someone who may not see the local sessions) any conversation not open in one of theirs, only
  counts in the rest; the totals are the account's, like the limits. `{ready: false}` until the first index is done.
* **Scratch** (header) opens a throwaway shell over the lower part of the page (a floating window on a wide screen) in the
  session's directory: `POST /api/scratch {from}` or `{cwd}` makes a tmux session marked `@tmux_web_scratch` (no status line, in
  no list, at most 8). While it is open the key bar, the commands menu and Files type into it; it has its own **Paste** (a text
  box to paste into when the browser will not hand over the clipboard), **Copy** (its selection, or its output in the Copy sheet),
  taller/shorter, **minimise** (hidden, still running: a dot on Scratch, which brings it back) and **Close**, the only thing that
  ends it. Leaving the page leaves it running too: the next session page of this account finds it (`GET /api/scratch`, one's own,
  the most recently used first) and shows it again if it was up when left. Above the Read view it is shown as a modal of its own.
  The API ends one that has had neither a client nor any output for a day (`TMUX_WEB_SCRATCH_IDLE`, seconds). `exit` in it
  closes the panel.
* **Files** (header) is a small file manager, working as this account's Unix user, that opens in the session's directory (the
  scratch terminal's while that is open): a tap opens a folder, the path bar goes back up (or to `/`), ⋯ on an entry offers cd,
  Scratch here, Insert path, Copy path, Rename and Delete (asks first; a folder goes with everything in it); for the folder shown:
  **cd here** (shells only), Insert path, Scratch here, New folder, `.hidden`, `~`. `GET /api/files?path=` (or `?from=<session>`)
  lists a folder, folders first; `POST /api/files {op: mkdir|rename|delete, path, name, to}` changes one entry (a single name,
  rename never replaces anything). A tap on a file opens it in the viewer (below); ⋯ has View too.
* **View a file** (Export, then View a file) shows a file of this machine without a terminal: type a path (absolute, `~/…`, or
  relative to the session's folder), tap **Paste a path and open it** (reads the clipboard; quotes, `file://`, shell escapes
  and a trailing `:42` or `#L42` line are understood), or pick one of the eight recent ones. The viewer takes the whole screen
  (over the Read view too) with Close, **Download** (top right, next to Close, for every file), Copy path, Reload, Source (the
  text behind a rendered file) and, where it helps, Wrap, Fit and Open in a new tab:
  * **Markdown** as GitHub would: headings, tables, task lists, code highlighting, KaTeX math, front matter folded away, its
    own images from this machine; a link to another file opens it here (Back returns), `#links` scroll. Sanitised (DOMPurify):
    no scripts, styles or forms.
  * **HTML** in a sandboxed iframe (`allow-scripts`, never `allow-same-origin`): it runs, but in an origin of its own, with no
    cookies and no way into this page or its API. Its stylesheets (and their `url()`s and `@import`s), scripts and images from
    this machine are fetched by the page and put inside it first, since a sandboxed page's own requests would not carry the
    Access sign-in in every browser; a link to another file comes back to the viewer.
  * **Images** (and SVG, shown as an image so its scripts never run) fitted on a checkerboard; Fit, a double tap or a double
    click shows the real size, two fingers zoom. **PDF** in the browser's viewer (a phone may show only page one: Open in a new
    tab), **video/audio** in the browser's player, **CSV/TSV** as a table with its header and row numbers kept in view, **JSON**
    pretty-printed, any other text with line numbers and highlighting (a line asked for is marked and scrolled to), anything
    else as a Download link. Text over 4 MB is shown cut, with a note.
  * **Save** (video, audio, images; PDF on a phone): on a phone or tablet it hands the file to the system share sheet, which
    offers Save Video / Save Image (Photos) and Save to Files on iOS, the gallery, Drive or Files on Android; a video or audio
    file also gets a big Save to Photos or Files button under the player. The first tap fetches the file (progress on the
    button) and opens the sheet at once when that took under 2.5 s; else, or when the sheet refuses (a stale tap, or an
    AbortError that comes back at once), the button says "Tap to save…" and the next tap opens it. A computer, a browser
    that cannot share files (or not this type), or a file over 300 MB (the browser reads it all into memory) is downloaded.
    Each step is written to the API's log (`POST /api/client-note`, `[tmux-web] page note …`, 30 a minute at most), and a
    save the page did not live to finish is reported on the next load (`save cut off`), for what cannot be tested here.
  `GET /api/files/view?path=&from=<session>` resolves the path and says what it is (`kind`: markdown, html, image, svg, pdf,
  video, audio, json, csv, text or binary; a file without a known extension is looked at). `GET|HEAD /api/files/raw?path=`
  sends the bytes (one byte range; iOS needs it for video) with `Cache-Control: private, no-store` (Cloudflare would otherwise
  keep a `.png` at its edge for anyone else behind the Access app), `nosniff`, and `Content-Security-Policy: sandbox …` on all
  but PDF (a sandboxed document gets no PDF viewer), so a file opened on its own runs nothing as this site; `&text=1` sends
  it as text/plain, `&download=1` as an attachment. Both work as the account's Unix user, for whoever may enter the account.
* `POST /api/sessions/:id/input` types into the session's Claude pane: `{instance, text}` or `{instance, key}`. It needs the
  same Access token, matching Origin, JSON body and session `instance` as rename/close, and it refuses (409) any pane that is
  not running Claude, so it cannot be used as a general way to type into a shell. `text` is control-character-stripped (so pasted
  text can never contain the bracketed-paste end marker), limited to 20000 characters, pasted with `tmux paste-buffer -p -r`
  and then submitted with Enter after a short settle delay (`TMUX_WEB_INPUT_SETTLE_MS` fixes it; default scales with length).
  First, if the input box on screen holds leftover text, it is emptied with `C-u`/`BSpace` (never `C-c`, whose second press quits Claude);
  a permission prompt or an unrecognised screen is left alone.
  `key` must be one of `Enter Escape Up Down Left Right Tab BTab C-u 1 2 3 4 5 y n`. `GET .../history?screen=1` returns only the
  visible screen, and transcript responses carry `busy` (a turn is running) and `asking` (a permission prompt is waiting), both read
  off the screen. That depends on Claude Code's wording (`✻ Creating…`, `✻ Coalescing… (7s · …)`, `Do you want to … 1. Yes`, checked
  against 2.1.291); if a future version changes it, `busy`/`asking` stay false and only the "Sending…" placeholder and the typing keep working.
* `server.mjs` is zero-dependency Node. It fails closed: until `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` are set
  in `~/.config/tmux-web/env`, every request gets 503.

## Stash and fork (Claude and Gemini sessions)

An agent card's **⋯** (and the terminal page's commands menu) offers:

- **Fork**: a new session `<name>-fork` in the same folder on a branch of the conversation, opened at once; the original is left
  as it is. Claude: `claude --resume <id> --fork-session …`. agy has no such flag: it opens the conversation
  (`agy --conversation <id> …`) and is sent `/fork` (what agy itself suggests when one conversation is open twice). Until a forked
  Claude writes its own transcript (with its first message) the Read view shows the conversation it came from.
- **Stash** (tap twice): the agent is told to `/exit` (Esc first when it is working or asking), and what it takes to start it again
  is kept: name, folder, agent, conversation id, title and its flags (only `--dangerously-skip-permissions`, `--model`, `--effort`,
  `--mode`/`--permission-mode`, `--add-dir`, `--agent` and a few more: `KEEP_FLAGS` in server.mjs). A session that held nothing else
  (one window, one pane) is closed. The list then has two tabs, **Active** (the sessions) and **Stashed**; **Resume** starts a new
  session (the old name, or name-2 …) in the old folder, types `claude --resume <id> …` / `agy --conversation <id> …` into its
  shell and opens it. A stashed one's **⋯** has **Fork** (a new session on a branch of it; the entry stays as it is), **Rename**
  (the name Resume will use) and **Forget** (two taps; the conversation itself stays where Claude or agy keep it).

- **Switch to Gemini / Claude** (tap twice): the same session goes on with the other agent. The conversation so far is written
  out as Markdown (`TMUX_WEB_HANDOFF`, default `~/.local/state/tmux-web/handoff/<time>-<name>-<agent>.md`, the newest ~600 KB,
  with the original record's path and how to resume it there; agy's own record is SQLite + protobuf, which Claude cannot read),
  the agent is told to `/exit`, and the other one is started in the same pane's shell with a first message to read that file and
  say where things stand: `claude [--dangerously-skip-permissions] '<message>'` / `agy [--dangerously-skip-permissions] -i
  '<message>'` (skipping permissions only if the old one did). Refused when the agent is the pane's own program (no shell to
  come back to). `POST /api/sessions/:id/switch { instance }`. The terminal page reloads; from the list it opens.

Only a conversation with something in it can be stashed, forked or switched; for agy only the one its process holds open (never the
folder's last one as a guess). API: `POST /api/sessions/:id/stash|fork { instance }`, `GET /api/stash`,
`POST /api/stash/:sid/resume|fork`, `PATCH /api/stash/:sid { name }`, `DELETE /api/stash/:sid`. The list is `TMUX_WEB_STASH` (default
`~/.local/state/tmux-web/stash.json`), one per account; an entry is seen by whoever has full access to its owner's sessions.
`TMUX_WEB_CLAUDE_BIN` / `TMUX_WEB_AGY_BIN` name what is typed (default `claude` / `agy`).

While the Read view is open the terminal under it keeps its size (the phone keyboard going up and down resized the pane, the
agent redrew its screen just as a message's Enter arrived, and that Enter was lost now and then); it is laid out again when the
view closes. If a message is still in the agent's box after its Enter, the API presses Enter again (at most twice) and logs it.

## Ask: a side branch answers questions (the Read view's Ask panel)

Select text in a Claude or Gemini conversation and a small bar offers **问AI** (the text goes into the panel as a quote and you
write the question), **什么意思** and **为什么** (asked at once, with the quote). The branch icon in the Read view's toolbar opens
the panel without a selection. It docks on the right of a wide screen (drag its edge to resize) and covers the view on a phone
(›, or Esc, closes it; the branch stays). Answers stream in and are always rendered (Markdown, math, mermaid, file links); text
selected in an answer can be asked about too.

The file viewer has the same panel (the branch icon in its header, and the bar over text selected in a rendered Markdown file
or in code). It is the same panel and the same branch: while the viewer is open the panel moves into it (docked beside the file
on a wide screen; on a phone a panel that was open closes, so the file just opened is not covered, and opens again when the
viewer closes), and goes back to the Read view, answers and all, when the viewer is closed. A question asked there names the
file: a chip **正在看 <name>** above the box (× takes it off until the viewer is closed) sends its path, so the branch is told
「关于文件 <path> 中的这段内容：> …」 or 「（我正在看文件 <path>）」 and can read the file itself. Over the terminal (the Read view
closed) the viewer offers the panel when an agent runs in the session; it closes with the viewer.

* **A branch, not the main agent.** The first question starts a second agent on a copy of the conversation: Claude from Claude
  is `claude -p --resume <main> --fork-session` (the whole conversation, read from Claude's prompt cache: a fork of a 66k-token
  conversation cost a 3k-token cache write in testing); any other pairing (agy has no fork; or Claude asked about an agy
  conversation, or the other way round) starts a new conversation that is handed the main one as Markdown
  (`TMUX_WEB_HANDOFF/<time>-<name>-branch.md`). It runs with `--dangerously-skip-permissions`, in the main conversation's
  folder, and its system prompt (agy: its first message) says it is a branch: it answers questions and may do side work the
  user asks for, but never takes over the main conversation's task, changes the files it works on, commits, pushes, deploys
  or restarts anything unless asked there.
* **One branch per main conversation state.** Follow-up questions go to the same branch while the main conversation stays
  where it was when the branch started. Once it has moved on (any new item, another conversation, `/clear`) the panel says
  so, and the next question deletes the old branch completely (the process, its transcript and Claude's `file-history` /
  `session-env` for it, or `agy conversations clean -y <id>`, and the hand-off file) and starts a new one from where the main
  conversation is now. **新分支** (tap twice) deletes it at once.
* **Asleep when idle.** The agent process stays up between questions (`--input-format stream-json`: one JSON line per question,
  the answer as JSON lines, partial text included) and is ended after `TMUX_WEB_BRANCH_IDLE` seconds (600) without a
  question; the next question starts it again on the same branch (`--resume <branch>` / `agy --conversation <branch>`). A turn
  is stopped after `TMUX_WEB_BRANCH_TURN` seconds (1200). **停止** interrupts Claude (a `control_request` interrupt: it stays
  up) or ends agy.
* **Agent, model, effort, style.** Claude or agy (default: the main conversation's), the model (Claude: the main
  conversation's own by default, which keeps the prompt cache, or Opus / Sonnet / Haiku / Fable; agy: its default or one of
  `agy models`), the effort (default medium) and the answer style: **对话** (2–3 sentences, like a chat), **简洁**, **直观详细**,
  **教学级** (from the ground up, with examples, diagrams and a question to check understanding). The style is part of the
  system prompt; changing model, effort or style restarts the agent on the same branch, changing the agent starts a new
  branch. Kept per person in `/api/prefs` (`branch.agent|claudeModel|geminiModel|effort|style`).
* API (`branch.mjs`): `GET /api/sessions/:id/branch?instance=&gen=&rev=` (what changed in the panel since; `view` access),
  `POST /api/sessions/:id/branch {instance, action: ask|meaning|why, text, quote, file, agent: main|claude|gemini, model,
  effort, style}` (`file`: the absolute path of the file asked about, from the viewer), `POST …/branch/stop {instance}`, `DELETE …/branch {instance}` (full access), `GET /api/branch/options`. What the
  panel shows is kept by the API (not read back from the agents' records) in `TMUX_WEB_BRANCHES` (default
  `~/.local/state/tmux-web/branches.json`, mode 600), with each branch's conversation id so it can still be deleted after a
  restart; branches of sessions that are gone, or untouched for three days, are deleted every ten minutes.

## Voice input (Soniox)

Speech to text, Chinese and English (also mixed in one sentence), through [Soniox](https://soniox.com)'s real-time model
(`stt-rt-v6`, about $0.12 an hour of speech):
* **Read view**: the mic beside the message box. Tap, speak, tap again; the words go into the box at the caret as they come (the box
  is read-only meanwhile, Cancel puts it back as it was), then correct and Send as usual.
* **Terminal**: the **Voice** button in the header opens a panel over the key bar that listens at once; correct the words, then
  **Type** (pasted, no Enter) or **Type + Enter**. Speak more adds to what is there.

The audio goes from the browser straight to Soniox (`wss://stt-rt.soniox.com/transcribe-websocket`, 16 kHz PCM from an
AudioWorklet, `public/voice-worklet.js`; `public/voice.js` is the client). This server only hands out a key for one stream:
`POST /api/voice/key {}` makes a Soniox temporary key (single use, 60 s to start, a stream of 10 minutes at most,
`client_reference_id` `tmux-web-voice`), at most 40 per person in ten minutes, so the account's own key never reaches a page. It is
the home account's API (the page asks `/api/voice/key`), so every account's page uses it. `voice.mjs`; settings:
`TMUX_WEB_SONIOX_KEY_FILE` (default `~/.config/tmux-web/soniox-api-key`, here a link to the harpsichord site's key),
`TMUX_WEB_SONIOX_ORG_KEY_FILE` (default `~/.config/tmux-web/soniox-org-key`; for the balance, see below), `TMUX_WEB_SONIOX_MODEL`.

**The list page** shows one line under the header to whoever sees the usage panel: the balance, what the last 7 days cost and the
last 14 days as bars (this site's voice input darker); a tap shows the days. `GET /api/voice/usage` reads Soniox's usage log (every
use of the key, e.g. lesson transcriptions too) and `/v1/organization/balance`, at most every five minutes. Soniox shows the
balance only to a key with the organization permission: without it the line leaves the balance out and the detail says so.

## Sending from the Read view: nothing goes missing

* **No input box, nothing typed**: before typing a message the API looks at the screen; without the agent's input box on it (a
  picker or menu is open, a dialog, the agent on its way out) it answers 409 `{ reason: 'no-box' }` and types nothing (the Enter
  after it would have chosen something in the menu). The message stays in the box, with **Show the screen** and **Send anyway**
  (`force: true`). A permission prompt is let through as before.
* **Not in the conversation**: a message that does not show up in the conversation is no longer dropped after 45 s. Once the
  agent has been idle for 10 s with it still missing (it waits while the agent works: a message sent then is queued), it is marked
  *Not in the conversation* and stays, with **Put back in the box**, **Send again** and **Dismiss**.
* **Sent lately**: the clock button beside the box lists the last five messages a person sent, from any session and device (voice
  text typed into a terminal too); a tap puts one back in the box (after a draft, never over it). `GET|POST /api/sent`, the home
  account's API, per person, `TMUX_WEB_SENT` (default `~/.local/state/tmux-web/sent.json`).

## Install

Requirements: Linux with systemd user services, tmux 3.x, Node 20+, [ttyd](https://github.com/tsl0922/ttyd) 1.7+, [Caddy](https://caddyserver.com) 2.x
(both single binaries; the examples expect them in `~/.local/bin`), and a Cloudflare Access application in front of the site: the
API accepts **only** a valid Cloudflare Access JWT (there is no password login), and refuses everything until it is configured.

1. Put the checkout somewhere (the example units assume `~/tmux-web`; adjust them if it is elsewhere).
2. Copy `systemd/tmux-web-*.service` to `~/.config/systemd/user/`, and `systemd/tmux-web-api.service.d/session-lifetime.conf` to
   `~/.config/systemd/user/tmux-web-api.service.d/` (it keeps tmux sessions alive across API restarts, see below).
3. `mkdir -p ~/.config/tmux-web && cp env.example ~/.config/tmux-web/env && chmod 600 ~/.config/tmux-web/env`, then fill it in (below).
4. `systemctl --user daemon-reload && systemctl --user enable --now tmux-web-ttyd tmux-web-api tmux-web-caddy`
   (`loginctl enable-linger $USER` keeps them running when you are logged out).
5. Point a Cloudflare Tunnel (or any reverse proxy) at `http://127.0.0.1:8890`. Caddy binds loopback only.
6. In `~/.tmux.conf`: `set -g mouse on` and `set -g history-limit 20000` (the list/phone scrolling expects them).

**Cloudflare Access.** Create a self-hosted Access application for your hostname with an allow policy for the people who may use it.
Put your team domain (`yourteam.cloudflareaccess.com`) and the application's AUD tag in `~/.config/tmux-web/env`
(`CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`); `ALLOWED_EMAILS` is an optional second check at the origin. If you add someone to the
policy, add them there too and `systemctl --user restart tmux-web-api`. Multi-user separation is **off** unless you create a users file
(see "Users and permissions").

## Users and permissions (optional)

**Multi-user is optional and off by default.** It is on exactly when a users file exists (`~/.config/tmux-web/users.json`, or
`TMUX_WEB_USERS`; `TMUX_WEB_MULTI_USER=0` forces it off even then). Without one, everybody Access lets in is simply the
operator: every session is shown to and usable by all of them, nothing is stamped with an owner, `/api/me` answers
`multiUser: false`, and the page shows none of what follows (no "Signed in as", no owner tags, no "Show sessions from" row, no
read-only views). Everything below describes the mode a users file switches on.

Several people can sign in (everyone in the Access policy and `ALLOWED_EMAILS`). Every session still runs as the one Unix
user; the web layer keeps them apart by **who started a session on the page**.

* A session made with **Create & open** records its creator's Access email in tmux (session option `@tmux_web_owner`).
  Sessions started any other way (a terminal, before this feature) have no owner and are shown as **Local**.
* The list shows your own sessions and the Local ones. Nobody else's, unless `users.json` lets you (below). Then a
  **Show sessions from** row appears (Mine, Local, each person you may view, Everyone); the choice is remembered per
  browser. People without that right never see the row, and the server ignores any filter they try to send.
* If you may only **view** someone else's session it opens **read-only**: you can watch the terminal and use **Read** (the
  conversation updates live), but there is no message box, key bar, rename or Close, and tmux attaches the client
  `read-only,ignore-size` so it cannot type or resize the owner's window. If you may **manage** it, it behaves like your own
  (read-write terminal, message box, rename, Close), with a reminder at the top and the owner named in the Close confirmation. A session you may not see answers 404 on every route, including the terminal WebSocket.
* The terminal WebSocket goes browser → Caddy → ttyd and never touches the API, so it is checked in `/verify`: Caddy hands it the
  real request URI (`X-Forwarded-Uri`; a client-sent copy is overwritten), and only `?arg=$N` (owner or Local) or
  `?arg=$N&arg=ro` (view-only) for a session you may see is let through; anything else on `/term/ws` is refused.

`~/.config/tmux-web/users.json` (path overridable with `TMUX_WEB_USERS`; see `users.example.json`; re-read when it changes,
and a broken edit keeps the last good version) holds only what differs from a plain user (the `//` notes are for illustration; real JSON has no comments):

    { "unowned": "all",                                  // who sees Local sessions: "all" (default), "viewers", "none"
      "users": { "owner@example.com": { "name": "Owner", "manageOthers": "all" },
                 "alice@example.com": { "name": "Alice", "viewOthers": ["bob@example.com"] } } }

`viewOthers` and `manageOthers` each take `"all"` or a list of emails. Managing implies viewing, so a superuser needs only
`"manageOthers": "all"`. "Viewers" in the `unowned` setting means anyone with either permission.
`"usage": true | false` says whether a person sees Claude's usage (the rings, the Spend card, the spend line on session cards;
`GET /api/usage` answers 403 otherwise, `/api/sessions` gives `spend: null` and `/api/me` says `usage: false`). Admins always
do, in every account; without the setting the people of the home account do and the people of another Unix account do not.
A backend whose people may not see it never reads its account's transcripts for spend (nothing is indexed until somebody who
may asks, e.g. an admin on `/a/<account>/`).

A signed-in email that is not listed is a plain user: it sees its own sessions (and Local ones per `unowned`) and nobody else's.
To add a person: add the email to the Access policy **and** `ALLOWED_EMAILS` (restart the API), then, if they should see
others, to `users.json`.

**Sharing.** Whoever may control a session (its owner, an admin, someone with `manageOthers`) can share it with other people of
the same account: the people icon on its card, then **Off / View / Control** for each person. They then see it in their list
("Shared with you" when it is a local one): View opens it read-only as above, Control as if it were theirs. The card shows
"Shared with …". It is kept in the tmux session option `@tmux_web_share` (`PUT /api/sessions/:id/share {instance, share:
{email: "view"|"full"}}`; `{}` stops sharing). Admins are never offered (they see everything anyway), nor the session's owner.

**Somebody else's session opens read-only.** A session that is not your own (someone else's, a local one you only see because it
was shared, any session of another account) attaches read-only even when you may control it, so a look does not resize their
window or type into it. **Take control** in the bar under the title reloads it read-write (`?control=1`); **View only** goes back.

**What this is not.** It separates people in the web UI and API; it is not a security boundary between Unix accounts. Anyone who
can open a terminal here can run any command as this user, so they could read other sessions through tmux itself, read files
or kill the tmux server. Give an account only to someone you would give that shell to. `unowned: "all"` means every user
can use your own terminal-started sessions (including Claude ones); use `"viewers"` or `"none"` to keep them to yourself.
For people who should not share a Unix user, see the next section.

## Several Unix accounts (optional)

One site can also serve several Unix accounts, so that someone works as their own Unix user. Every account runs its own copy
of the API and ttyd as that user (its sessions, `~/.claude` transcripts and uploads are its own), with its sockets in
`/run/tmux-web/<account>/`. One Caddy, run by the **home** account, sends `/a/<account>/api/*` and `/a/<account>/term/*` there;
everything without `/a/` is the home account's. The page is the same everywhere (its links are relative, so under
`/a/<account>/` it talks to that account); everybody's display preferences (`/api/prefs`) and the account switches
(`/api/accounts`) are kept by the home account.

    browser ─► Access ─► cloudflared ─► Caddy 127.0.0.1:8890 (run by the home account)
                                         ├─ /api/*, /term/*            ─► /run/tmux-web/<home>/   API + ttyd as the home account
                                         ├─ /a/<acct>/api/*, /term/*   ─► /run/tmux-web/<acct>/   API + ttyd as <acct>
                                         └─ the page, also /a/<acct>/  ─► /opt/tmux-web/public

`/etc/tmux-web/users.json` (see `deploy/users.example.json`):

    { "home": "zihan", "accounts": ["xyp"], "unowned": "viewers",
      "users": { "zihan@example.com": { "name": "Zihan", "admin": true },        // every account, every session
                 "wfh@example.com":   { "name": "wfh" },                          // the home account: own sessions (and shared ones)
                 "xyp@example.com":   { "name": "xyp", "account": "xyp" } } }     // the xyp account only, all of it

* `home` is the account that runs Caddy; a person without `account` works in it. `accounts` lists the others. `admin` may enter
  every account and do anything with every session there.
* Each backend lets in only its own account's people and admins, and checks that itself (a request that reaches the wrong
  backend finds nothing): anyone else gets 403 from its API and its terminals. Its `/api/me` then says `allowed: false` and the
  person's `myAccount`, and the page moves them to `/a/<myAccount>/`.
* In an account other than home, its people may do anything with every session in it, local ones too (they all run as them),
  and there is no owner filter. In the home account everything in the previous section applies (owners, `unowned`, sharing).
* An admin gets an **Account** row: a chip per account (green: running, amber: starting or stopping, grey: off) and **Turn on /
  Turn off** for the others. Off stops that account's API and ttyd (about 100 MB), never its tmux sessions. The switch is
  the file `/etc/tmux-web/accounts/<account>` (`on`/`off`, also fine to edit by hand); the account's own `tmux-web-switch.path`
  (a systemd user unit, running as that account) starts or stops the two to match within a second or two. While an account is
  off its page says so, with **Turn it on** for an admin; its own people are told to ask an admin, and the page opens their
  account by itself once it is on.
* A backend started with `TMUX_WEB_MULTI_ACCOUNT=1` (the units do) refuses every request while the users file is missing or
  names no `home`, instead of treating everybody as its operator.

**What this is and is not.** Each account's sessions run as its own Unix user, so file permissions between accounts hold. But the
home account controls the others: it runs the front door, owns `/opt/tmux-web` (the code every account runs) and `/etc/tmux-web`,
and can reach every account's sockets, so anyone who can run commands as the home account (in a terminal here too) can act as
any account. Also check the other accounts' Unix groups: `sudo`, `lxd` or `docker` make an account root-equivalent, whatever the
web allows.

**Install** (systemd, Node 20+ at `/usr/bin/node`, ttyd and caddy in the home account's `~/.local/bin` or in `/usr/local/bin`):

1. `sudo deploy/setup-root.sh <home> <account>...`, once and again after adding an account. It makes `/opt/tmux-web` and
   `/etc/tmux-web` owned by the home account (no sudo needed afterwards), copies ttyd and caddy to `/usr/local/bin`, makes the socket
   directories at every boot (tmpfiles.d; another account's is `2750 <account>:<home's group>`, so only the front door gets in),
   installs the units in `/etc/systemd/user`, and for every other account turns on linger, writes its switch (`off` unless it
   exists) and enables `tmux-web-switch.path`.
2. As the home account, `deploy/install.sh`: copies the checkout to `/opt/tmux-web`, the first time also `~/.config/tmux-web/env`
   and `users.json` to `/etc/tmux-web/` and the old per-user units to `~/.config/tmux-web/old-units`, then (re)starts the home
   account's API, ttyd and Caddy; accounts that are on restart with the new code. Run it again after every change.
3. Edit `/etc/tmux-web/users.json` (re-read on change). Add every person to the Access policy and to `ALLOWED_EMAILS` in
   `/etc/tmux-web/env`; after changing env, run `deploy/install.sh` again (accounts that are off read it when turned on).

## Services (systemd --user)

    systemctl --user status tmux-web-ttyd tmux-web-api tmux-web-caddy
    journalctl --user -u tmux-web-api -f        # shows why a token was denied
    systemctl --user restart tmux-web-api       # after editing ~/.config/tmux-web/env
    systemctl --user restart tmux-web-ttyd      # detaches all web clients (sessions survive)

The API service needs `systemd/tmux-web-api.service.d/session-lifetime.conf` installed at
`~/.config/systemd/user/tmux-web-api.service.d/session-lifetime.conf`, followed by
`systemctl --user daemon-reload`. Its `KillMode=process` keeps a tmux server spawned by the API
running across API restarts; the systemd default would terminate every session in that process group.

## Desktop notes

* **Selecting text** while tmux or Claude Code has mouse tracking on: hold Option (Mac) or Shift (elsewhere) and drag; that forces
  xterm.js's own selection instead of sending the mouse to the program.
* The screen is drawn on a **canvas** (xterm.js's canvas addon, `public/vendor/xterm-addon-canvas.js`, loaded into the terminal page),
  not with ttyd's `rendererType=dom` text layout. The DOM renderer lays a row out with the browser's own text flow and corrects each
  run's width with a letter-spacing computed from a measurement; a glyph drawn wider or narrower than measured (fullwidth
  punctuation, `❯ ● ⏸ ✻` and the like, all over Claude's screen) pushed the rest of the row off the cell grid, so a drag selection
  started a character late or early (the first character "eaten") and ended away from the pointer. On a canvas every glyph sits in its
  own cell. Phones keep the DOM renderer; `localStorage.setItem('tmuxweb.renderer', 'dom')` switches a desktop back.
  The addon must pair with the xterm.js inside ttyd (`@xterm/addon-canvas` 0.7.0 for ttyd 1.7.7; 0.5 throws on it): re-test after a ttyd upgrade.

## Phone notes

* Key bar (phone, two rows of seven with Enter, shown as ⏎, down the right edge): Esc, the commands key (`>_`), Tab, ^U, ↑ ↓, ⌫ /
  ^A, ← →, ^E, |, /, ~ (^A start of line, ^E end, ^U clear back to the start). Up/down and left/right are two colours and never
  one pair right above the other. On a touch screen ← or → held opens a small row of **×5 ×10 ×20** over the key: slide onto
  one and let go, or let go and tap one. Desktop: the same keys in one row. Tablet: bigger keys, plus ^C, **Send now** (Claude Code's
  Ctrl+X Ctrl+S, `chat:sendNow`: a message queued while Claude works is sent at once, interrupting the turn) and ⇧Tab, with the
  arrows as a cross and Enter in its middle. Page up/down are round bubbles on both edges of the terminal, shown with the key bar.
  The Read view shows **Send now** next to Stop while a message you sent waits for a busy Claude (API key `SendNow`).
  The commands key opens a small menu above the bar: **claude** (types `claude --dangerously-skip-permissions` and Enter),
  **/resume**, **/compact**, **/model**, **/effort**, a row of `/effort max | xhigh | high | medium | low`, **Send now** (typed, then Enter a moment later as a separate keystroke, because Claude Code treats text that
  arrives together with a newline as a paste), **Paste** and **Ctrl-C**. Claude's own commands and Send now only show while
  Claude runs in the session (the session list's `claude` field), and `claude` only while it does not. With the phone keyboard up the menu is a compact grid of six chips. `claude` is greyed out ("Already running") while Claude is the
  pane's foreground program, since it would be sent to Claude as a message. The menu closes on a tap elsewhere, Esc, or a
  second tap on the key; with a keyboard, arrows/Home/End move and Enter chooses.
  A tap sends its key on release; horizontal swipes scroll the compact bar without sending keys.
  Arrows and page keys repeat when held without moving.
  The outlined keyboard icon and **Key bar** label toggle it; the highlighted state means it is visible.
* When the phone keyboard opens or vertical space is short, the header becomes one compact row
  and the key bar becomes one horizontally scrollable row. The terminal refits to the visual viewport. The keyboard is told
  from a turned screen by comparing heights at the same width (an iPad turned on its side stays in the normal layout), and while it
  is up the home-indicator inset is not kept free (it is under the keyboard). With a short view and the keyboard up, Screen & keys
  shows only its keys while you type.
* Every button on a touch screen is at least about 36–44 px; the Read view's Detach is a 44 px target set apart from the tools.
* If the keyboard (plus iOS's AutoFill bar and Safari's bars, or a zoomed page) leaves the terminal fewer than 13 rows, Claude
  Code may not fit its screen (its bottom block alone is 8-10 rows in a long session): its input line falls off the bottom and the cursor ends up on the rule under it. In that case the
  title bar folds away, the key bar slims down and, only if still needed, the font shrinks in half-pixel steps (never below 9px; the saved size is
  untouched). Everything comes back when the keyboard closes. The hidden input also asks iOS not to show AutoFill.
  The layout is re-checked whenever the viewport, the key bar or the terminal's own box changes, and four times a second for
  the viewport itself (iOS does not always announce a change). If the cursor is still found on a line of ───── while the
  keyboard is up, the page first nudges the size (tmux re-reads it and Claude redraws), then, on a short screen, takes one more
  font step; it never types anything into the program, and starts afresh when the viewport height changes. Below 7 rows even
  the key bar steps aside. The commands menu ends with a small grey line (build, columns×rows, font, view height, mode,
  attached clients, and the flags above): that is what to send along when the phone looks wrong.
* A tap on the terminal focuses it (the keyboard opens) but is never sent to the program as a mouse click: tmux and Claude
  Code both ask for mouse tracking, and Claude Code moves its text cursor to a clicked column, so on a touch screen the tap that
  opened the keyboard used to move the cursor into the middle of the input. On touch devices xterm.js therefore keeps mouse
  tracking off (the programs' request is remembered); computers are unchanged.
* One-finger swipe scrolls tmux history (needs `set -g mouse on`, which `~/.tmux.conf` has, plus
  `set -g history-limit 20000`). For anything longer, use **Read**.
* If a tmux window is `window-size manual` (e.g. after `resize-window`), a larger client only gets dots around it;
  `tmux set -w -t SESSION:WINDOW -u window-size` puts it back to automatic.
* `A-`/`A+` change the font size (remembered per browser).

## Tests

Run `node --test test/*.test.mjs` (the plain `node --test test/` form does not work on Node 22). Every test starts its own
`tmux -L` server and Access signing keys, so it never touches real sessions. `server.test.mjs` covers authentication,
Origin/content-type restrictions, name validation and conflicts, rename without pane/window loss, explicit close
confirmation, and survival of other sessions. `history.test.mjs` and `transcript.test.mjs` cover the read-only views
(hand-written jsonl: backward pagination, every classification, truncation, ANSI, a half-written last line, non-Claude panes
→ 404, two Claude panes in one directory each getting their own conversation; `TMUX_WEB_CLAUDE_COMMAND='^sleep$'` lets a `sleep` pane stand in for Claude). `input.test.mjs` drives a fake Claude terminal (bracketed paste on) to check exactly which bytes arrive. `users.test.mjs` covers ownership, the per-user list, the permission matrix on every route, `/verify` for terminals,
config reloads, and multi-user being off without a users file. `accounts.test.mjs` runs a home and a personal account side by
side: who may enter which, admins, sharing, `/api/accounts` and the switches, and refusing everything without a valid users file.
`branch.test.mjs` drives side branches with a stream-json stand-in for `claude -p` (fork arguments and system prompt, the
same process for follow-ups, a restart on another style, Stop, a new fork once the main conversation moves on with the old
branch's file deleted, idle and resume, delete, the saved state), the options and prefs, and `/api/files/check`.
`scratch.test.mjs` and `files.test.mjs` cover scratch terminals (directory, hidden from lists, close, sweep, the cap) and the
file API (listing, links, mkdir, rename without replacing, delete, refused names). `usage.test.mjs` runs `/api/usage` against a stand-in for Anthropic: the request it makes, the history it keeps, and no login, an
expired or refused one, a rate limit and an odd answer. `spend.test.mjs` prices hand-written transcripts (every token kind, fast
mode, long Haiku prompts, a synthetic answer, one answer written as several lines and continued later, a subagent), checks a
session card's numbers, the weekly rate from a usage history, which conversations each person sees named, and a restart from
the saved index. `helpers.mjs` is the shared scaffolding; it points every test at its own Claude login file, transcripts
directory, spend index and an unreachable usage URL, so no test reads the real login or transcripts, or asks Anthropic.

## Vendored libraries

`public/vendor/` serves the reading view's renderer from this site, so the phone needs no outside network:
marked 15, DOMPurify 3, KaTeX 0.16 (woff2 fonts only; the CSS is rewritten to match), highlight.js 11 (common build plus
`matlab`). They load when Read first opens a conversation. mermaid 12 (5.7 MB) loads only when a diagram is on screen. See `public/vendor/README.md` for versions and how to update.

For browser checks, use a separate stack with a test Access issuer, private sockets and an isolated
tmux server. Check inline editing, persistent terminal/reconnect, keyboard visibility, cancel/error/
confirm close flows, return to the list, and narrow mobile layouts.
