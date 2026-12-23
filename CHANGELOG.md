# Changelog

What changed in each TRouteAI release. Update with `trouteai update`; on a hosting panel,
deploy again.

## 1.3.3 (2026-12-23): no stop after a failed web chat refresh, safer temporary files, security updates

Updating from 1.3.2 keeps your accounts, keys and combos. No database changes.

### Security

- **ws 8.23.4**, the WebSocket library of the live dashboard and of the providers that use a
  socket. It fixes two published denial of service advisories.
- **Removing a rule from a key group removes it from that group only.** Before, the address of
  one group could remove a rule that belongs to another group.
- **The Volcengine sign-in page copy is private and kept once.** When the Volcengine console
  sign-in could not find the account page, it saved a copy of that signed-in page under a fixed
  name in the shared temporary folder, readable by other users of the computer, and it wrote
  through a link someone had placed at that name. The copy now goes into a folder of its own that
  only you can read, and each new copy replaces the one before.
- **The OpenCode pool status file is opened safely.** TRouteAI reads this file from the shared
  temporary folder. It checked the file and then opened it by name again, so a link swapped in
  between was followed. It is now opened once, never through a link, and the checks read the file
  that was opened.

### Fixed

- **A failed web chat cookie refresh no longer stops TRouteAI.** When a browser-backed provider
  failed to refresh its sign-in cookies (for example because its browser was closed at that
  moment), the failure was left unhandled and the whole server stopped. The request now gets the
  error and the server keeps running.
- **A refused config save no longer leaves a new API key behind.** On **CLI Code**, saving a
  tool's config with no key chosen made a new "CLI Auto-Key" first, also when the save was then
  refused (a tool without a config file to save, or a config file TRouteAI may not write from
  where it runs). The save is now checked before a key is made.
- **A request for `*` gets a short answer.** A request such as `OPTIONS *`, which some proxies and
  scanners send, was answered with a server error and wrote a 14-line error to the log each time.
  It is now refused with 400 and logs nothing.

### Under the hood

- Next.js 16.5.3 and newer patch and minor releases of the libraries built into the dashboard;
  one unused library is gone.
- The install of the packed package is now tested on Node.js 22.22.2, the oldest version TRouteAI
  supports, and for every change that ships in the package.
- The type check counts errors per file and reads the route types the build writes; the smoke
  test fails when the server logs an error; a check holds that `llms.txt` matches the docs.
- Unused code is gone: 140 unused imports and a few unused values, and an unused copy of the
  custom tool call translation (its check now runs the live path).
- The usage report check holds that the server's thread stays free while the separate thread
  builds a report, by its CPU time and by a timer that must keep firing.

## 1.3.2 (2026-12-22): the Costs pages no longer hold up every request

Updating from 1.3.1 keeps your accounts, keys and combos. No database changes.

### Fixed

- **A usage report no longer stops every other request.** The Costs, Budget, Usage and API
  Manager pages build their figures from the whole usage history. On a busy install (about a
  million usage rows, a 1.4 GB database) one Costs overview took 25 seconds, and for all that time
  the server answered nothing else: chats through TRouteAI, `/v1` calls and `/healthz` waited, and
  the next page opened took as long. The report is now built on a separate thread with its own
  read-only connection. The server keeps answering while it works, and the figures are the same.
- **CLI Code and CLI Agents say why they cannot see your tools.** Opened from another address than
  the computer TRouteAI runs on, these pages marked every tool "not found · Not detected", also the
  ones that are installed. Tool detection works only on that computer; the pages now say so and
  mark each tool "Not checked".
- **Health no longer asks you to send requests first.** With no provider failure on record, the
  Provider Health card said "Nothing to show yet. Send a few requests first." even after hundreds
  of requests. It now says that no provider has a failure on record.

### Under the hood

- A check holds that the separate thread's report is the same as the one built on the server's
  thread (the Costs overview in two time zones with its 1d, 7d and 30d figures, one key's
  breakdown, the per-key totals and a range that reaches the daily summaries), that it writes
  nothing, and that the server's thread stays free while it works.
- `TROUTEAI_ANALYTICS_WORKER=0` builds the reports on the server's thread as before;
  `TROUTEAI_ANALYTICS_WORKER_TIMEOUT_MS` (default 5 minutes) ends a report that runs longer, with
  an error for that page.

## 1.3.1 (2026-12-21): the stop deadline on SixPanel, whole combos in a settings backup

Updating from 1.3.0 keeps your accounts, keys and combos. No database changes.

### Fixed

- **On SixPanel, a server that does not stop is ended in time.** SixPanel starts TRouteAI with a
  memory limit on the command line (`node --max-old-space-size=512 bin/trouteai.mjs`). With that
  limit the command ran the server in its own process, so the 1.3.0 deadline that ends a server
  still running 20 seconds after the stop signal never applied there. The command now runs the
  server as its child with the given limit, as it does for every other start, and the deadline
  holds. The **Restart** button works there too.
- **A settings backup carries every combo whole.** With **Hide paid models** on, the backup left
  out the paid steps of each combo, and an import of that file wrote the combos back without them.
  The setting still hides them in the dashboard; the backup no longer does.
- **Onomeo's six free models are out of the free catalog.** Its site, its API and its models page
  answer "Application not found". They were not part of the monthly free figure, which is unchanged.

### Under the hood

- The API reference says what a settings backup does not carry (model-to-combo mappings,
  reasoning routing rules, key groups, model aliases, custom models, pricing, proxy settings and
  usage), so an import is not taken for a full restore.
- The weekly re-read of the free catalog's sources shows red only for a page a person must read
  now: a sentence is gone, or a page with sentences to expect, or one that is gone, could not be
  read. A page that refuses the job's runner and has nothing to expect yet is listed in the report.
- The checks hold the free-tier summary route and the fields that managing programs read from it,
  and drive the `trouteai` command itself to its stop deadline.

## 1.3.0 (2026-12-20): a built-in Free combo, one free-token figure, quick stops, settings backup

Updating from 1.2.2 keeps your accounts, keys and combos. No database changes.

### New

- **A built-in Free combo.** **Combos**, **Free** makes a combo over the official free tiers you
  connected, in this order: OVHcloud (its free tier needs no key), Groq, SambaNova, Cloudflare,
  Gemini and OpenRouter's free models. When one tier is at its limit the request goes to the next,
  and the tier waits until its own reset: the time its answer names (Groq, SambaNova, OVHcloud) or
  its fixed hour (Cloudflare and OpenRouter at 00:00 UTC, Gemini at midnight Pacific time). Only
  providers you connected are used. Gemini's free tier may use your prompts to improve Google's
  products: the template, the Gemini step and the **Free tiers** page say so. The old free-stack
  template is gone.
- **One free-token figure, with its date.** The **Free tiers** page, `GET /api/free-tier/summary`
  and the README show one monthly figure, counted only from free tiers that hold: one account each,
  no card, deposit or ID check, terms that allow this use, and each provider's own page read for
  this release. The page says how many providers it comes from and the date it is counted for.
  Free tiers whose prompts may train the provider's models say so on the page.
- **Every free catalog row names its source and the day it was checked**, and offers that ended
  are out of the catalog. A weekly job in the repository re-reads each cited page and proposes the
  changes for a person to check; it never changes the catalog by itself.
- **Settings backup without a stop.** `POST /api/settings/backup/export` gives one file with the
  settings, accounts, provider nodes, combos, teams and API keys while TRouteAI runs; credentials,
  node header values and the team each key bills to are in it only when asked for, and then
  sealed under a passphrase of at least 12 characters (the readable part has the header names
  only). Model-to-combo mappings, reasoning routing rules, key groups, model aliases, custom
  models, pricing, proxy settings and usage are not in it. `POST /api/settings/backup/import`
  writes it back by id and deletes nothing: what the file does not carry stays, and a combo or
  team whose name exists under another id updates the one here, so its mappings and keys stay.
  A safety copy of the database is always made first, also with automatic backups off; when it
  cannot be made, nothing is imported. Both need the dashboard sign-in or the local command's
  token; an API key is refused.

### Fixed

- **JSON imports keep what hangs on a combo and the whole provider node.** An import used to
  replace each combo row, which deleted its model-to-combo mappings and reasoning routing rules,
  and a combo of the same name under another id took the place of the one here. Provider nodes
  lost their chat and models paths, custom headers, icon, custom JSON config and daily reset. A
  team whose name existed under another id failed the whole import.
- **A stop ends in seconds.** Closing the database at a stop set off the settings watch, which
  opened the database again and checked the whole file; on a large database on a busy computer
  that held the stop past the service manager's wait (90 seconds), which then killed it. The stop
  now closes the database once, and the `trouteai` command ends a server that is still running 20
  seconds after the stop signal.
- **Long requests no longer stay in memory after their answer.** Each finished request was kept,
  with its whole body, for two more minutes by the timer that clears its dashboard detail: about
  150 MB at two requests at a time with a coding tool's long conversations. It is freed when the
  answer ends.
- **On SixPanel, the keys that seal your data stay with your data.** The package's `sixpanel.json`
  had SixPanel make `JWT_SECRET`, `API_KEY_SECRET` and `STORAGE_ENCRYPTION_KEY` and keep them in the
  website's settings, apart from the data folder. A copy of the data folder without those settings
  (a new website made from the file, a restore into a website made again) then started with new
  keys, and the stored provider credentials, API keys and passkeys no longer opened. A new website
  now gets the keys from TRouteAI in its data folder (`server.env`), which deploys keep and backups
  carry. An existing website keeps the keys SixPanel made for it; nothing to do.

### Under the hood

- The README says SixPanel is made by the same authors as TRouteAI and is optional.
- A stop check of the test suite no longer fails on a busy computer.

## 1.2.2 (2026-12-17): no empty Kiro answers, overage shown apart, quieter logs, security updates

Updating from 1.2.1 keeps your accounts, keys and combos. One setting changes: how long usage
history is kept (below).

### Security

- **Next.js 16.5.2.** It fixes eight published Next.js advisories, among them denial of service
  through streamed responses and image optimization, and a bypass of query conditions in
  middleware.
- **ws 8.23.3**, the WebSocket library of the live dashboard. It fixes two published denial of
  service advisories.
- **An API key is refused the moment it expires.** A key that had been used in the minute before
  its expiry was still accepted for up to a minute after it.
- **The backup folder is private.** Older versions created `db_backups` and some copies in it
  readable by other users of the computer. Shortly after start, TRouteAI now sets the folder to
  owner-only (0700) and its own backup files to 0600. Links are never followed.

### Fixed

- **Backups made before older updates are removed.** Only the two newest copies made before a
  database update are meant to be kept, but copies named by an older version were never counted, so
  each update left another full copy of the database behind (2.8 GB for a 1.4 GB database on one
  install). They now count with the others. Manual backups are never removed by this rule.
- **The logs keep hours of history again.** A combo that lists each account as its own step wrote
  a warning for every account that was resting or switched off, on every request: tens of thousands
  of lines in a few hours, enough to push everything else out of the log files. Each such state is
  now logged once, then at most every 10 minutes while it lasts, and names its account. Routing is
  unchanged.
- **The prompt injection guard's note comes once, not with every request.** In its default mode
  the guard only writes a note and changes nothing, but a chat sends the same text with every
  turn, so the note came on almost every request. The same findings are now noted once, then at
  most every 10 minutes.
- **The Resilience settings page saves its own defaults.** Saving the page without changes was
  refused because the combo wait card's default (90 seconds) was above the server's limit
  (30 seconds). The limit is now 5 minutes, the value the gateway itself accepts, and the card's
  fields stop at the same limits.
- **Usage history is kept for 30 days, as the dashboard says.** The settings that older versions
  wrote set it to 365 days, so the database kept a year of per-request rows and grew without a
  stop (1.4 GB after two weeks on one busy install). An install that still has those 365 days now
  keeps 30; any other value you set is kept. Older rows are added to the daily usage summary
  before they are removed, so your usage totals stay. To keep more, set **Usage History (days)**
  under **Settings**, **General**.
- **A Kiro model that Kiro has switched off on one account no longer gives an empty answer.** Kiro
  then refuses every request for that model before answering, with no reason, and the client got
  an empty answer. Now that model is locked on that account only, for 10 minutes at first and
  longer when it happens again. The request goes to the next account at once, and **Resilience**,
  **Connections** shows "Model unavailable on this account" and when it ends. A refusal about the
  request itself is passed on as before, and one request never locks a model on more than three
  accounts.
- **A Kiro account at its overage limit for one model keeps serving its other models.** Kiro's
  "You have reached the limit for overages." held the whole account back until the end of the
  month. Now only that model is locked on that account (an hour at first), the request goes to the
  next account, and the dashboard says "Model limit reached on this account".
- **The Limits page shows a Kiro account's plan and overage use apart.** With Overages on in Kiro
  an account keeps working past its plan. Its card now says "Using overage" in amber with the
  plan's credits and the overage used (for example 10,000 / 10,000 · +1,057 overage), or "Overage
  on" while the plan lasts, and is never shown as exhausted. With Overages off it stops at its
  limit as before; a used-up overage cap, when Kiro reports one, also stops it.
- **The proxy log stays at its size limit while the gateway runs.** Its limit of 100,000 rows
  was applied only at start, so a gateway that ran for days kept every row of those days (more
  than twice the limit after two and a half days on one install). The cleanup every six hours
  applies it now.
- **A combo step pinned to a switched-off account is skipped quietly.** Each request through
  such a combo still tried the step: it failed without sending anything and left a failed attempt
  and a warning. It is now skipped like a switched-off model.
- **The Health check switch of a connection is hidden.** It promised a test of the models every
  12 hours, but nothing ran that schedule. It comes back when the schedule does.
- A harmless note about a duplicated module no longer appears as a warning at every start.

### Under the hood

- Newer patch and minor releases of the libraries built into the dashboard.
- Code of retired providers and removed features that nothing loaded is gone (40 files).
- The test runner counts a check that crashes or prints nothing as failed.

## 1.2.1 (2026-12-14): non-streamed answers no longer fill the memory, real Kiro overage limits

Updating from 1.2.0 keeps your accounts, keys and combos. No database changes.

### Fixed

- **A request through a combo no longer stays in memory after it ended without a stream.** A
  non-streamed answer, an upstream error or a request that ended early kept its request and answer
  bodies in memory for good, so a gateway that served many of them grew until its memory guard
  answered 503. Measured against a stand-in Kiro: 1,140 non-streamed combo calls in 56 minutes grew
  the gateway's memory by 24 MB, against 428 MB on 1.2.0.
- **The Limits page shows the real credits of Kiro accounts with paid overage.** Every such account
  said "100% left" next to its real count (for example 9,565.77 of 10,000), and after a refresh
  the same cards could fall back to an unknown "0% left" with no numbers. They now show the share
  of the plan's credits that is left. Routing is unchanged: paid overage still keeps such an
  account usable past its plan.
- **The Resilience page no longer calls every connection healthy.** Its Connections table showed
  "Healthy" for each row, a switched-off connection too (next to "Disabled") and one that nothing
  had ever tested or used. A switched-off connection now shows Disabled only, one with nothing
  measured shows Unknown, and the measured states (cooldown, circuit open, terminal) stay as they
  were.
- **A combo step stops watching for a stall once it has answered.** The watch that lets the next
  step of a combo avoid an account that just stalled stayed on every step that answered. It now
  ends when the step's answer, or the first part of it, has come. A step that stays silent still
  sends the next step to another account.
- **Kiro's usage, model list and connection checks follow `TROUTEAI_KIRO_RUNTIME_URL`.** With that
  setting (a Kiro stand-in on this computer, as the tests use), only chat went there; the usage
  limits, the model list and the checks of a new connection still went to Amazon. They now go to
  the same place. A URL on another computer is still ignored.

## 1.2.0 (2026-12-12): the new dashboard, more than 150 new providers, passkeys and two-factor sign-in

Updating from 1.1.13 keeps your accounts, keys, combos and settings, and Kiro, Claude Code and
combos keep working as they did. The first start adds the new tables and columns to the database
(migrations 138 to 245 and a few dated ones); nothing is dropped, renamed or deleted.

### Dashboard

- **A new dashboard layout** in TRouteAI's own colours, light and dark: a new shell and sidebar,
  and every page rebuilt on it. A menu you saved on the Menu page is kept.
- **New pages:** CLI tools and agents (set-up per tool, with backups of their settings files that
  can be restored), the request translator, API endpoints with the API reference built in, access
  tokens for the CLI, relay tokens, batches, conversations, model discovery, free tiers and free
  provider rankings, compression and context studios, the media cache, search tools, team costs,
  log export, a profile page, and Resilience pages for connections and cooldowns.

### Providers and API

- **More than 150 new providers**, among them Devin Desktop and Openference with browser sign-in,
  xKiro with its daily free-token usage, and ChatGPT sign-in.
- **New API endpoints:** classification, segmentation, multimodal embeddings, sound generation,
  speech to text and text to speech with a voice list, session leases, registered keys, and a key's
  own quota (`/v1/quotas`).
- Connections can have a tokens-per-minute and a tokens-per-day budget; a request's prompt tokens
  count against it.
- `TROUTEAI_SESSION_TTL_MIN` sets how long the gateway remembers a client's session after its last
  request (15 minutes by default).

### Sign-in and safety

- **Passkeys and two-factor sign-in** for the dashboard. Password, single sign-on, passkey and
  two-factor sign-ins share one session store, so a sign-out or a password change ends the session
  everywhere.
- At start, TRouteAI warns when your settings sit in a `.env` inside the installed package, where
  the next global update would delete them.
- The new features that need a background job start only when you turn them on and stop when you
  turn them off.
- **Your own patterns for private data run under a time limit.** A pattern you added on the PII
  settings that runs too long on a message is switched off: masking goes on with the built-in rules
  and your other patterns, the request completes, and the PII settings card marks the pattern as
  switched off. Saving the PII settings again turns it back on. A saved pattern that fails the quick
  test is now marked there too, instead of being skipped without a word.
- **Stored key digests are hardened:** client keys are now checked against a digest made with this
  install's own secret. Your existing keys go on working, used or never used; there is nothing to
  do. If you give `API_KEY_SECRET` yourself, keep giving it.
- **Lighter than 1.1.13:** an idle server uses less memory (188 MB against 233 MB, measured), and
  installing runs no script that downloads anything.
- **On Windows the install takes several minutes:** on GitHub's Windows machines it took 7.5 to 16
  minutes, as the package has about twice as many files as 1.1.13. Let it finish.

### What works differently from 1.1.13

- **Kiro is priced per token, as in 1.1.13,** on the usage and cost pages, in per-key budgets,
  team costs and the model list; usage recorded by 1.1.13 keeps its cost. The credits Kiro reports
  are written only to the log, and no client gets a credit or cost field.
- **A Kiro account whose sign-in Kiro no longer accepts is switched off,** whether a request or the
  background token check finds it, so no more requests go to it. Sign in again to bring it back.
- **A test that asks the provider nothing cannot switch a banned account back on.** Kiro's test
  only checks the token's expiry, so it cannot see a ban: Test, Test all and the background check
  leave a banned or switched-off Kiro account as it is, also one banned while it waited in Test
  all. Switching the account on yourself turns it back on and clears the ban.
- **DuckDuckGo AI Chat no longer runs with no setting.** Turn on the browser pool
  (`TROUTEAI_BROWSER_POOL=on`) to use it. duck.ai sends a challenge script that must run before
  each chat; without the browser pool TRouteAI would run it inside its own process, where a hostile
  script could read your settings and saved keys or stop the gateway.
  `TROUTEAI_DDG_UNSAFE_NODE_SOLVER=1` still runs it there, at your own risk. With neither setting,
  DuckDuckGo answers an error that names both settings, its card says the same, and automatic
  keyless routing leaves it out.
- **An account that refuses is skipped within the request.** When an upstream account refuses a
  request without answering it, the request goes on to another account. An account that refused 3
  requests in 10 minutes that another account then answered is taken out by itself for a while. The
  client gets another account's answer or the refusal itself, never an empty answer, and a refusal
  is not kept to be replayed for a repeated request.
- **Cloudflare Workers AI and Fal.ai refuse a model id that could reach another path.** A saved image
  model whose id has parts such as `..` answers an error (400) and nothing is sent. Every built-in
  model id still works.
- **Saved ChatGPT Web accounts need a new sign-in** on the ChatGPT Web card before they answer
  again.
- **Providers this release retired answer "retired".** The Providers page lists them with where to
  add the account again (Windsurf is now Devin Desktop, for example). Your saved accounts stay, so
  1.1.13 still finds them. Custom prices you saved under a retired provider's id are no longer used.

### Going back to 1.1.13

Going back means putting back the snapshot of your data folder taken before the update: the updater
of a dashboard that manages TRouteAI takes it by itself; if you update by hand, copy the data folder
(`~/.trouteai` by default) first. A data folder that 1.2.0 has updated does not work under 1.1.13 as
it is: 1.1.13 no longer accepts your client keys there. What you changed after the update is not in
the snapshot.

## 1.1.13 (2026-12-10): Kiro chats no longer fill up with "(empty)" texts

Updating from 1.1.12 keeps your accounts, keys and combos. Two database changes run on the first
start, both only adding: a `cache_metrics` table for the semantic cache's hit, miss and
tokens-saved counters (fresh and updated installs now have the same tables), and an
`original_cost_usd` column in `semantic_cache` (entries stored before the update keep it empty).

### Kiro

- **Kiro chats no longer fill up with "(empty)" texts.** For an earlier assistant turn that holds
  only tool calls, the gateway sends Kiro the text "(empty)". The models copied it into their own
  answers before a tool call, the client sent those copies back as real text, and they piled up
  turn after turn. Now an assistant text that is exactly "(empty)" is left out of the history sent
  to Kiro (OpenAI and Claude clients), so the earlier turns Kiro has cached stay the same, and an
  answer text that is only "(empty)" no longer reaches the client, streamed or not. An answer that
  holds nothing else keeps it, so a wanted empty reply does not turn into an error. Other text,
  long runs of spaces included, still streams at once. `TROUTEAI_KIRO_TOOL_TURN_TEXT` sets the text
  sent for such a turn: unset keeps "(empty)", `none` sends an empty content, and any other text of
  up to 40 characters is sent as it is.
- **Kiro API keys work in us-east-1 and find their region.** Chat and the key test go to the
  regional Amazon Q host, us-east-1 included (the old host took the key but answered 400 to every
  chat). The import form offers "Find it for me" (the new default), us-east-1 or eu-central-1:
  "Find it for me" or an empty region tries both and keeps the one that accepts the key, and any
  other region is refused with a clear message. A key that does not work in the chosen region is
  refused at import instead of being saved. One key now shows Kiro the same machine id on every
  call (import, test, chat, model list, quota).
- **A second Kiro account no longer replaces the first.** Google and GitHub sign-ins, and members
  of one organization, share a Kiro profile, so adding another such account, or one with the same
  e-mail and another AWS profile, used to update the first connection. It is now added as its own
  connection. Importing the same IAM Identity Center account again still updates it.
- **Kiro refuses fewer requests because of the tool history.** A tool result that answers no call
  of the turn right before it (a late or repeated result, one without an id) goes into the message
  as text instead of making Kiro refuse the whole request. Failed tool runs reach Kiro as failed on
  every path, and each result stays with its own call when ids repeat or come out of order.
- **Kiro models:** model ids in any letter case work (`MiniMax-M2.5`, `Claude-Sonnet-4-5`), effort
  and thinking suffixes too. Kiro Claude models offer a Max effort in the model list and the model
  editor, Sonnet 5 on Kiro lists its reasoning efforts, and a no-think variant can no longer be
  turned back to thinking by a client's thinking block.
- **Kiro answers:** an answer served fully from Kiro's cache keeps its usage figures (before, it
  showed no cache use and an input of 0). A tool call that a non-Claude Kiro model writes as JSON
  text becomes a real tool call when the tool is declared, named as the request spelled it. Codex
  namespace tools come back under the name the client declared.

### Claude Code and the Claude format

- **Thinking stays on in agent loops.** Thinking is now removed only before an assistant prefill.
  A request that ends on a tool result keeps the thinking the client or the effort chose, so an
  agent loop no longer drops to another thinking level after its first tool call, and on Kiro every
  turn of the loop sends the same thinking line, which keeps Kiro's cache. An explicit "thinking
  off" stays off.
- **Readable thinking for Anthropic API keys.** A request that asks for readable thinking
  (`thinking.display: "summarized"`) no longer gets the redacted-thinking beta added by the
  gateway. `TROUTEAI_REDACT_THINKING=false` never adds it. Claude subscription sign-ins keep it, as
  it is part of Claude Code's own request;
  `TROUTEAI_CLAUDE_OAUTH_SUMMARIZED_THINKING_UNREDACTED=true` lets a subscription request that asks
  for readable thinking go without it, and with `TROUTEAI_REDACT_THINKING=false` as well it applies
  to every subscription request that did not ask for redaction itself.
- **Claude subscription:** Claude Code's fast mode works (no more 400). A 403 "Request not allowed"
  or another request refusal no longer starts a token refresh. An account that hit its monthly
  spend limit is parked for the long cooldown instead of being tried again. Claude Code sessions
  running side by side each keep their own account (session affinity reads
  `X-Claude-Code-Session-Id`). Retries keep the client's system instructions and the field order of
  the first send, and a stale `claude-cli` User-Agent override older than the built-in one is
  ignored so the newest models are not refused. Claude Fable, Mythos, Sonnet 5.5 and Haiku 5.5
  agent requests send the beta that allows system turns inside the conversation.
- **Anthropic API keys:** the gateway no longer adds the Claude Code identity on its own (a Claude
  Code client still sends its own). Dotted model names such as `claude-haiku-4.5`, as the model list
  shows them, reach Anthropic in the dashed form it accepts, also with an effort suffix, and
  `anthropic/claude-opus-4.5` stays on the Anthropic connection with its 64K output limit.
  Structured output (`output_config.format`) reaches Anthropic. The caller's temperature is kept on
  Opus and Sonnet 4.x, and with thinking on it is set to 1 only when the request sends a sampling
  value. Claude Sonnet 5 is costed at its list price, $2 / $10 per million tokens.
- **Fewer 400s from Claude-format providers.** A forced tool choice leaves extended thinking out
  (Claude cannot do both); thinking without a budget gets the model's default; an empty system turn
  adds no empty text; a prefill that ends in whitespace is trimmed; tool calls replayed without a
  tool list get stub declarations; tool input is always an object; every tool result carries
  `is_error`; a tool schema with `anyOf` / `oneOf` / `allOf` at its root is flattened; a tool with
  an empty type is sent as a custom tool, and the hosts that refuse an explicit custom type get it
  without one; Claude-format targets are no longer cut to 128 tools, and trimming a long tool list
  keeps the forced tool and every tool already called, in their order. A forced tool choice gets the
  same name prefix as the declared tools, and Claude Code keeps its own tool names on Anthropic's
  own API. Claude
  Code's `diagnostics` field no longer fails a request; a Claude-shaped gateway whose model name has
  no "claude" is asked once more without it. A `safeguards` field without its beta is dropped on the
  direct path, and a provider prefix left in a tool's model field is removed. History blocks that
  another provider wrote with its own server-tool ids are left out before a request goes to
  Anthropic, and the gateway's web search and web fetch ids use only characters Anthropic accepts,
  so a mixed combo no longer fails on every later turn. A non-Claude model on an
  Anthropic-compatible server no longer gets signed Claude thinking from earlier turns. Line-wrapped
  base64 images and PDFs are accepted, strict tools and `allowed_tools` are carried over, and an
  effort-variant model id finds the provider's alias of its base model.
- **The thinking budget fits the provider's output limit without eating the answer.** A large
  `max_tokens` with a low effort keeps its room for the answer, and when no thinking fits, the
  request keeps the caller's own `max_tokens` (held to the model's limit).
- **Claude clients get clean answers from other models.** Tool arguments that a model sends as JSON
  inside a string arrive decoded; `<think>` text from DeepSeek-R1, QwQ and similar models arrives
  as a thinking block, also when the tags are split across chunks; every translated thinking block
  has a signature field; two tool calls that share an index stay apart, and calls without an id or
  with arguments before the name are kept; tool calls written as text in `<tool_call>` or
  `TOOL_CALL` form run as tools; tool names come back in the spelling the request declared. A Gemini
  safety stop ends as `refusal`. An answer that holds only thinking, or stops for tool use with no
  content, is no longer called empty; a clean empty stream (`end_turn`) stays a normal answer; a
  stream with no content at all ends with one Anthropic-style `api_error` the client retries.
- **Claude Code features through other models.** Tools that Claude Code adds during a session
  (deferred MCP tools) reach every target that is not Anthropic's own API, Kiro, MiniMax and GLM
  included. Hook context in the middle of a conversation goes to OpenAI-compatible providers as a
  user turn and stays in order on providers that want the system text first. A reasoning effort
  changed mid-conversation is followed, adaptive thinking keeps the effort the client chose (high
  no longer becomes xhigh), and Max effort is passed on where the model takes it. PDF and document
  blocks reach OpenAI-format providers, a failed tool result reaches OpenAI-format models marked as
  failed, a small `max_tokens` on a tool request is no longer raised to 32,000, and a Claude request
  to a Responses model keeps its `max_tokens` limit. The web fetch and web search fallback tools are
  built in the client's own format, so they reach the model on every route. Claude Code's
  per-turn billing line is left out on non-Anthropic hosts, so their prompt cache stays valid.
- **The auto-mode classifier setting "always" answers only the classifier's own requests.** Before,
  it answered every Claude-format request on the route with "allow", which swallowed normal chat.
- **A turn with signed thinking is never rewritten by the gateway's text changes,** so the next
  request no longer fails with "Invalid signature in thinking block".

### OpenAI, Responses and Codex

- **Codex keeps its prompt cache per conversation.** A request that names no session gets a cache
  key per conversation instead of one per workspace, two Claude Code sessions routed to Codex get
  their own cache (read from Claude Code's session header), a system prompt sent through Chat
  Completions goes back into the cached prefix as a developer message, and the session headers and
  `prompt_cache_key` carry the same conversation id.
- **Codex gets requests as the client sent them.** The reasoning object keeps only effort, summary
  and context, so fields from other APIs (`enabled`, `max_tokens`, `exclude`) no longer cause a 400
  on every combo step; `enabled: false` turns reasoning off unless an effort was chosen. A native
  Codex client gets no placeholder instructions and no reasoning summary it did not ask for;
  translated clients (OpenCode, SDKs) get neutral instructions. `service_tier` and an explicit
  `parallel_tool_calls` reach the backend.
- **Responses tools on Chat providers.** Tools of the default namespace keep their bare names
  (Codex `exec`, `wait`), namespace tools come back with their namespace and name through Claude,
  Gemini and Kiro, a forced or allowed tool that names a namespace child works, and forced custom
  tools work. Images that a tool returns reach vision models: the newest 16 within 20 MB are sent
  each turn (`TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_COUNT`, `TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_BYTES`), and
  older ones are left out in steps of half the limit, so earlier turns stay the same and the
  provider's prompt cache keeps working in long screenshot sessions. Tool schemas a client cut short
  are cleaned before strict providers see them, a tool call without a result no longer fails with
  "No tool output found", a neutral `tool_choice` without tools is dropped, and Codex sub-agent
  messages and collaboration calls (`spawn_agent`, `send_message`, `followup_task`) work. A
  Responses request sent to a Chat, Claude, Gemini or Kiro target keeps its token limit.
- **Developer instructions reach every model.** Instructions sent with the developer role through
  `/v1/responses` reach Gemini, Antigravity, Kiro and other targets as system instructions (they
  were dropped). OpenAI and Azure keep the developer role, and the per-model "preserve developer
  role" setting takes effect.
- **Responses answers tell the truth.** An answer cut by the output limit or the content filter
  ends as `length` or `content_filter`, a failed or cancelled `response.done` is an error (so a
  combo moves on), and no answer ends twice. Text after a tool call goes to a new message item, so
  Codex no longer stops with "OutputTextDelta without active item". A tool call in the same chunk as
  inline reasoning is kept, a GitHub Copilot reasoning summary is no longer sent twice, and a tool
  call whose arguments are cleaned keeps them when the stream ends early and is sent once. Gemini
  and Antigravity streams without a finish reason end as completed again.
- **Fewer failed OpenAI-format requests.** Tool call arguments that are missing, empty or broken are
  sent as `{}`; a multi-call turn with only some results gets the rest filled in; results sent after
  a later message move back next to their call; each result keeps the call id it names whatever the
  order; a content block sent as a bare object keeps its text; client metadata on a content part no
  longer causes a 400. OpenAI's own Chat API gets `reasoning_effort` instead of the reasoning object
  it refuses, a camelCase `reasoningEffort` is accepted, a strict provider that rejects
  `reasoning_effort` is asked once more without it, and a reasoning field is no longer sent twice.
  Auto-learn also learns from a provider that says a parameter is deprecated (for example
  `temperature`) and leaves it out. A `max_tokens` the client set for a reasoning model is kept
  instead of raised. Strict Chat providers no longer get `conversation_id`. A null entry in tools,
  messages or input no longer breaks session matching. A `messages` entry that is not an object
  gets a 400 instead of a 500.
- **Answers arrive whole and as sent.** A streamed tool call for a tool without parameters ends
  with `{}`; a cached or forced reply with several tool calls streams every call; emoji sequences
  and the Persian and Arabic half-spaces are kept; typed or numeric content arrives as text;
  streamed thinking from OpenAI-compatible models is kept, also next to a reasoning summary; a real
  reasoning text beside a placeholder is kept. A request without tools no longer holds back prose
  that looks like a JSON tool call. A whole JSON answer sent as an event stream to a
  non-streaming request is read instead of failing; an event stream that holds only an error fails
  so a combo falls back; a cut stream ends as cut, not as a clean stop. A provider's own stream
  `id`, `retry` and comment lines are no longer passed on. Claude stop reasons get their OpenAI
  names, and a full context window ends as `length`.
- **Claude requests to OpenAI-format models keep their meaning.** A turn that holds only block types
  OpenAI cannot take keeps a short notice instead of vanishing, and a strict Claude tool goes to
  OpenAI as strict only when OpenAI's strict mode takes its schema, so optional parameters stay
  optional.
- **Slow thinkers are no longer cut off.** High-effort reasoning, adaptive thinking and
  thought-signature streams get the longer wait for the first byte (also on the request's own
  timer, so a short `FETCH_TIMEOUT_MS` no longer wins), a signature counts as progress, and a
  stream with only reasoning or a legitimate cut by the output limit is a real answer, not an
  empty-response error.

### Gemini and Antigravity

- **Tool results reach the model.** A tool result sent without an id (the usual case) answers the
  oldest open call of the same function instead of arriving empty; calls without an id get stable
  ids, so the same history sends the same bytes and the prompt cache keeps working; a reused call id
  no longer hands an earlier turn the later result; results of 0, false or an empty string are kept;
  text results go as the tool's own text; results come last in a merged user turn; `$` keys inside
  results no longer look like broken schema references. Ids the gateway makes never repeat one the
  client set, also on the native Gemini route.
- **Tool schemas keep their meaning.** An enum keeps all its values with the right type (before only
  the first survived, as text), empty-string enum values are removed, parameters named like schema
  keywords keep their schema, odd shapes (a bare type name, a list instead of properties, tuple
  items) become proper schemas instead of failing on every account, `parametersJsonSchema` tools
  are kept, and the gateway no longer adds a `reason` argument to tools without parameters.
- **Requests and answers:** stop sequences are passed on, a null stop is no longer sent, images that
  a tool returns and HTTPS image URLs go as image parts, Claude clients' turns become one content
  per role, emoji and joiners in tool arguments are kept, and tool names come back as declared, also
  where Gemini had to rename them. Every call of a parallel tool turn keeps its own thought
  signature, signatures are stored per connection and model family (a Claude model on the same
  connection never gets a Gemini signature), non-streamed answers' signatures are found by the next
  request, and signatures in use stay in memory during long tool loops. A stream cut before its
  finish ends with an error, the usage chunk sent after the finish reaches Antigravity clients, and
  Claude Code's billing line is left out of Gemini system instructions.
- **Antigravity accounts whose usage view shows no remaining share for a model are no longer marked
  used up,** so new accounts are not skipped. A reported 0 % still blocks.

### Caching and usage figures

- **Cache figures are right for more providers.** A real cache read is no longer hidden by a 0 in
  another field, cache writes inside usage details count as writes, and the cache figures of
  Ollama, Bedrock, Command Code (no longer counted twice), Antigravity, Gemini, DeepSeek
  (`prompt_cache_hit_tokens`) and MiniMax (`cache_read_input_tokens`) show up and are priced at the
  cached rate. OpenAI and Responses clients see cached tokens and cache writes, streamed or not;
  Claude clients no longer lose cache writes from `input_tokens`. A Cursor turn that resumes after
  tool results reports the earlier prompt as cached. The `[USAGE]` log line stays green when a
  provider reports zeros.
- **Prompt caching works in more places.** Bedrock Claude and Nova requests carry cache points for
  the client's cache markers (at most 4, latest kept; only on models that take them, one-hour only
  on Claude 4.5 and later). Mistral, OpenRouter `anthropic/*` models, Command Code (one session id
  per conversation) and Cursor (one conversation id per client conversation) keep their cache across
  turns. Anthropic-format clients that send no cache markers get breakpoints on Anthropic (Claude
  Code is left as sent), the last tool-result turn of a translated tool loop is cached, markers stay
  on a moved system turn and on text that replaces a marked file, and an empty marker no longer
  pushes a real one out. `TROUTEAI_CLAUDE_CACHE_TAIL_TTL_1H=true` gives the conversation tail the
  one-hour cache that system and tools already use, so a pause over five minutes does not rewrite
  the cache; a one-hour write costs twice the input price instead of 1.25 times, so leave it off
  for fast loops. When old messages are dropped to fit the window, the notice no longer counts them,
  so the cache keeps matching.
- **The semantic cache stores only whole, reusable answers.** Cut answers, refusals and filter
  blocks, "no longer supported" notices, answers with tool calls, streamed answers the summary may
  have cut and answers masked for personal details are no longer stored. Its key includes tool
  calls, tool results and options that change the answer (parallel tool calls, logprobs,
  verbosity, effort, output and generation settings, audio, web search). A hit comes in the
  client's own format (Claude and Responses clients no longer get Chat Completions events), reports
  the original request's cost as the saving, and closes its own row in the live request list.
- **Reasoning replay** has a feature flag (Settings, Feature flags, on by default); turned off,
  reasoning is no longer stored and sent back. Replayed reasoning stays with the API key and
  session that produced it, covers DeepSeek v4.1 and later, keeps the expiry of entries read from
  the database, is kept for answers without a tool call only on providers that replay it, and never
  stores the internal "summary unavailable" text. Long DeepSeek and Xiaomi conversations do less
  work per request (400 messages: 2.1 ms to 0.7 ms at 2 KB a message, 7.3 ms to 2.0 ms at 20 KB).
- **Idempotent replays** are kept per API key, use the replay window from Settings, Cache (one hour
  at most), and keep at most 10,000 keys and 32 MiB in memory; an answer over 4 MiB is not kept.
- **Memory stays bounded.** The `/v1/models` answer cache keeps at most 64 answers and 16 MiB and is
  no longer dropped by cooldowns and error clears; long streamed tool calls use far less memory;
  parallel misses of the settings, pricing and connection caches share one database read. When no
  vision-capable account can describe an image, that result is remembered for 30 seconds
  (`TROUTEAI_VISION_BRIDGE_NEGATIVE_CACHE_MS`, 0 turns it off) instead of checking every model for
  each image; adding or changing an account ends it at once.

### Combos and accounts

- **Every combo step gets the request the client sent.** Translating a request no longer changes
  the client's messages, content blocks or cache marks, so the next target of a combo no longer sees
  the previous target's edits.
- **A conversation with many misplaced tool results is repaired in one quick pass** instead of
  stalling the server, and a very large conversation with one such result no longer fails.
- **A failed read of the combo list or the proxy settings is no longer kept for 10 seconds,** so a
  provider set to use a proxy is not sent direct after one failed read.
- **A backoff reset never sets a banned, expired or used-up account back to active.**
- **Accounts keep one stable order:** moving an account to a later place puts it exactly there, and
  two writes in the same millisecond no longer mix up the order.

### Security and privacy

- **Kiro "import from this computer" works only from the computer itself.** The local-only bypass
  list can no longer open it: the access page refuses a bypass prefix that reaches such a path, and
  a list saved earlier with one no longer locks the page (the row can be removed and is left out of
  every save).
- **With Redis, a revoked, disabled or deleted API key is always refused,** because the key is
  checked against the database even while Redis still holds an old entry; one unneeded Redis write
  per check is gone. `DISABLE_SQLITE_AUTO_BACKUP` no longer turns off the shared Redis rate limits
  and auth cache.
- **The `/v1/models` answer cache keys its entries by a keyed digest of the API key,** so the raw
  key is not held there.
- **The dashboard's service worker no longer handles or caches the client API addresses** (`/v1`,
  `/models`, `/chat`, `/responses` and the rest) or the sign-in pages, in any letter case.
- **Personal-details masking in streams:** routing data, encrypted reasoning, signatures, token log
  probabilities and Responses settings pass unchanged and never land in the answer text; when a
  stream fails midway the whole masked answer goes out before the error, which keeps its own masked
  message and code (`context_length_exceeded` stays, for agents that compact); tool arguments named
  `p`, `format` or `provider` are masked again; each Claude block keeps its own masking.
- **Saving settings, database or cache settings and proxy settings takes the safety backup before
  the write,** so the backup holds the old values.

### Dashboard

- **The Health page's cache figures show the semantic cache that answers requests** (entries, hits,
  misses, hit rate) instead of an unused cache that always read 0. Clearing them empties the memory
  cache and keeps the stored answers.
- **The "always preserve client cache" setting takes effect when saved** from the cache settings,
  and deleted connections no longer show cached quota.
- **List pages answer 400 for a page, limit or offset that is not a whole number,** and a models.dev
  sync request with a wrong field answers 400 with the reason instead of an empty 500. Model lists
  and embedding combos no longer scan database statistics.

### Other providers

- **Bedrock:** user and assistant turns always alternate (a tool result and the next user message
  form one turn), tool ids outside Bedrock's pattern get a stable valid form and stay with their own
  results, and guardrail stops end as `content_filter` and a full context window as `length`.
- **GLM:** the client's own thinking choice is kept, the Anthropic transport always sends a valid
  thinking budget (or leaves thinking out when `max_tokens` cannot fit it), and `glm-5.2-high`,
  `glm-5.2-max` and connections with thinking on by default get the longer first-byte wait.
- **Zed:** tool calls of Claude models come back under the client's own tool names.
- **Cursor:** a request with `tool_calls` that is not a list no longer crashes the translator.
- **Qoder:** the usage view gets a fresh job token when the cached one is refused.
- **MiMo V2.5 and V2.6 on OpenCode Go** get an effort they take (high or low), **Cloudflare Workers
  AI** models that refuse "none" get low, and **custom OpenAI-compatible providers** take Responses
  requests with hosted tools and custom tools again; a custom provider whose endpoint is a relative
  path (`/v1/messages`) has its format detected.

## 1.1.12 (2026-12-09): a Kiro conversation over the window needs fewer refused tries

Updating from 1.1.11 keeps your accounts, keys and combos.

### Fixed

- **Kiro: a conversation over the model's window needs fewer refused tries before it goes on.**
  Kiro says "too long" without a number, and the gateway told Claude Code the conversation was
  one token over, so Claude Code shortened its summary request by one round per try. The gateway
  now reports 5 % over the window. Measured with real Claude Code against a stand-in Kiro: 32
  refused summary requests became 3 over six conversations, and from the first refusal to the
  next answer 8 requests became 6. The cost: up to 5 % of the window more of the oldest history
  can leave the summary than was needed.
- **Kiro: a stop reason that says the context window is full is passed on as such** (a reason
  containing CONTEXT_WINDOW or CONTEXT_LENGTH: `model_context_window_exceeded` for Claude
  clients, `length` for OpenAI clients) instead of passing for a normal end of turn. Kiro's own
  word for it has not been seen yet. A stop reason the gateway does not know is logged once, with
  the word and the frame counts only.

## 1.1.11 (2026-12-09): long Kiro sessions no longer refused or read twice, full thinking on tool turns

Updating from 1.1.10 keeps your accounts, keys and combos.

### Changed

- **Kiro: a turn that carries a tool result now keeps the full thinking length of the chosen
  effort.** Before, such a turn got a quarter of it (16,000 at most) by default; in a measured run
  the shorter length gave one wrong answer in 24 and the full length none. The shorter length is
  now an opt-in (`TROUTEAI_KIRO_SHORT_TOOL_TURN=1`).
- **Kiro: the thinking length follows a `budget_tokens` value up to the model's limit** (before,
  32,000 at most), and a request with thinking but without `max_tokens` is no longer held to
  32,000 tokens: it gets the model's own limit.
- **Large conversations that start close together are sent to different accounts.** A new one goes
  first to an account that is not starting a large one at that moment; a running conversation
  stays on its account.
- **Requests from Claude Code are never shortened by the gateway's compression**: it compacts by
  itself. Other clients are shortened as before when compression is on.
- **Kiro: the context line sent with each message names the date (UTC), no longer the time of
  day.** A model that is asked for the time of day no longer gets it from the gateway.
- **Kiro answers report reasoning tokens, and the log shows each answer's thinking size and its
  longest pause between chunks.** Refusals are counted by masked account and request size, a
  refusal that comes after an answer began and thinking that a retry dropped are logged, and the
  gateway logs a memory sample of itself every five minutes.

### Fixed

- **Long sessions with a lot of thinking are no longer refused as too long before they reach the
  model.** The size check counted the thinking of earlier turns, which the provider does not
  count: one session of about 204,000 tokens was taken for 930,000.
- **Kiro: a "prompt is too long" answer now ends the turn after one try** instead of trying every
  account (measured: 27 accounts, 104 seconds). Claude Code then compacts and goes on.
- **Kiro: the step after a large message no longer reads that message in full a second time.**
  Each earlier turn is now repeated exactly as it was sent, so Kiro's cache serves it. Measured on
  the second step of a session: 4 to 7 seconds sooner at about 144,000 tokens and 10 to 20 seconds
  sooner at about 400,000, at about a quarter of the credits. The first request after the date
  (UTC) changes is read in full once.
- **Reasoning tokens are no longer added twice for providers that report them inside the output**
  (the OpenAI format): totals and token limits.

## 1.1.10 (2026-12-07): Next.js 16.5.1 and the latest patch fixes

Updating from 1.1.9 keeps your accounts, keys and combos. Nothing changes in how the gateway works.

### Changed

- **Next.js 16.5.1** (from 16.5.0), with its matching lint configuration.
- **The latest patch fixes of next-intl (4.16.4), fflate (0.8.4) and js-yaml (5.5.1).**

## 1.1.9 (2026-12-07): honest backup import, a backup with its key, safer account and proxy writes

Updating from 1.1.8 keeps your accounts, keys and combos. Import database now refuses a file whose
accounts this gateway cannot open: read **Fixed** first if you import databases from another gateway.

### Added

- **Settings > Storage > Backup with its key.** It downloads the database together with the key
  that opens its accounts, sealed with a passphrase you type (at least 12 characters, not saved
  anywhere). Import database takes the `.trbk` file and asks for the passphrase, so a new gateway
  gets accounts it can use. A wrong passphrase, or a file that was changed or damaged, is refused
  and nothing is imported.
- **Importing a backup with its key replaces this gateway's own key.** The new key is written to
  `server.env` in the data folder and used at once. The previous key is kept beside the
  pre-import backup (and beside older backups), and the import notice says where, so Restore can
  still bring those backups back.
- **When this gateway takes its key from a `.env` file or its environment** (for example the site
  settings of a hosting panel), a backup with its key is refused and nothing changes: that setting
  would win at the next start and the imported accounts could not be opened. Move the key into
  `server.env` in the data folder, restart, and import again.

### Fixed

- **Import database no longer answers "imported" over accounts this gateway cannot open.** If even
  one account in the file was saved under another storage key, the whole file is refused with how
  many accounts cannot be opened, and nothing is replaced. Before, the import said it worked and
  the accounts could not be used. A file whose accounts all open imports as before.
- **Restore uses the key that opens the backup's accounts.** When the key kept beside a backup
  opens more of its accounts than the current key, Restore puts that key back (the notice says
  so). Otherwise it restores with the current key, as before. Restore is never refused because of
  accounts; the notice says how many still cannot be opened, so you can add them again. When the
  key is set in a `.env` file or the environment, the kept key is not used and the notice says why.
- **Accounts of providers without sign-in no longer undo each other.** On the accounts card, Add,
  Remove and Distribute proxies each send the whole account list, so a second press before the
  first write was back sent the old list: a removed account came back, a new account was lost, or
  a removed account got a proxy. Now, while one of them is on its way, Add and Remove are greyed
  out, Distribute is greyed out while Add or Remove runs, and a second press of Distribute does
  nothing until the first ends. They come back once the write ends, also when it fails.
- **Windsurf:** an error whose message carries a malformed `%` escape now reaches you with its own
  text. Before, the decode failed and the answer said only "URI malformed".
- **Media providers page, Embedding and Web fetch cards:** Run works with API keys required. The
  two routes now accept the signed-in dashboard, as the other media routes do since 1.1.8. A
  request with no key and no dashboard sign-in, or with a wrong key, is still refused.
- **Settings > Routing:** when the server refuses to delete a model routing rule, a notice now
  shows its reason, or a plain sentence when the server gives none. Before, the row stayed and
  nothing was said.
- **Settings > Proxies, Test:** a saved proxy stored with no port is tested on 8080, the port the
  list shows, with its saved login.
- **`POST /api/settings/proxy/test` with a `proxyId`** tests the host and port in the request,
  not only the saved ones. The saved login is used only at the saved address; a login field left
  out or sent as `***` keeps the saved value there. Another address gets only the login the
  request carries.
- **Haiper, Ideogram and Leonardo images** download with the same limit as Freepik (50 MB, 60
  seconds), so a large or slow image no longer fails on these three only.

### Checks

- **A check keeps Kiro requests cache-friendly:** the first three requests of one Claude Code
  conversation must send the same conversation id, tool list and history prefix, with no time line
  or billing line in the system turn.
- **Microsoft 365 Copilot (hardening):** the error read from the answer stream goes through the
  same cleaning as Copilot (web) before it is returned. Today the stream lines are already
  cleaned, so nothing changes for you.

## 1.1.8 (2026-12-06): caches and keys keep requests apart, safer outbound calls, many fixes

Updating from 1.1.7 keeps your accounts, keys and combos. Some things work differently: read
**Changed** first if you use the semantic cache, OIDC sign-in, key model lists or web search.

### Changed

- **The semantic cache tells more requests apart.** Its key now includes the system prompt or
  instructions, the tool list, the token limits and the output format, not only the messages. A
  request that differs in one of them gets its own answer instead of a stored one. Answers that
  1.1.7 stored are not found again, so the cache fills up anew after the update.
- **Requests sent at the same moment share one upstream call only when they are the same request.**
  The de-duplication compares the whole request, so two different prompts never share an answer.
- **An Idempotency-Key replay also compares the Responses input and the Gemini contents,** so two
  such requests with one key but different text no longer get the same answer.
- **Task-aware and web-search routing keep the model you asked for when your key may not use the
  model they would route to.** Before, the routed model was used even if the key's model list did
  not allow it.
- **A key allowed `provider/*` gets only that provider,** not another provider whose id starts the
  same way.
- **Web search sends a stored search key only to the address set in the dashboard.** A
  `provider_options.baseUrl` from a request is used only for a search provider without a key (such
  as a keyless SearXNG), and that address must be public.
- **OIDC sign-in:** an empty allow list now lets nobody in; the sign-in sends a state, a nonce and
  a PKCE challenge and checks them on return; changing the OIDC issuer, client or allowed subjects
  asks for the current password; a backup import leaves the OIDC and local-only sign-in settings
  as they are.
- **With the TLS fingerprint on, a request meant to go direct no longer goes through the proxy
  set in the environment.**
- **Poe Web has its own alias,** so its requests no longer pick the Poe API-key accounts.
- **Limits on waits named by an upstream or a request:** a Retry-After or reset header locks a
  model for at most 30 days, ModelScope's own 429 retry waits at most one minute, and an Adobe
  Firefly video or image waits at most 30 minutes whatever `timeout_ms` says.
- **Codex image generation refuses `n` above 10** instead of starting one upstream call per image.
- **Webhooks no longer follow a redirect** to an address the webhook check would refuse.

- **API keys limited to some endpoint kinds are checked on every address of a route,** also on
  `/api/v1/...`, `/v1/v1/...`, the short addresses (`/models`, `/responses`, `/codex`,
  `/chat/completions`), `/v1/providers/<id>/...` and the VS Code addresses. In 1.1.7 such a key got
  through there. `/v1beta/models` now counts as chat, so a key allowed only "models" gets 403 there.
  Keys without an endpoint list work as before.
- **Settings changes that contain any OIDC field ask for the current password,** even when the value
  is unchanged; a script that sends the whole settings object gets PASSWORD_REQUIRED. An OIDC
  sign-in started before the update and finished after it fails once; start it again.
- **Semantic cache entries of requests with temperature 0 and a system prompt, tools or a token
  limit miss once** after the update, then fill again.
- **Claude prices follow the list:** cache reads cost a tenth of the input price, cache writes 1.25
  times; Fable, Opus 4.5 to 5.5, Sonnet 5.5 and Haiku 5.5 have their list prices. Usage recorded
  before the update keeps its old cost.
- **Passthrough provider models are stored with their provider in front.** Models added this way
  under 1.1.7 stay hidden; add them again.
- **Image downloads from Haiper, Ideogram and Leonardo** go through the default limits (20 MB, 15 s);
  Freepik and Kie get 50 MB and 60 s.
- **A model alias saved through the models route is stored the way the router reads it.** Aliases
  1.1.7 saved the other way round keep working.
- **Log clean-up deletes only the copies log rotation made,** not other files in the log folder.
- **The Feature Flags page shows "warn" for the injection guard when nothing is set,** the mode it
  runs in.
- **The flow views (Home map, combo Live view) use @xyflow/react 13;** they look the same.

### Safer

- Dashboard pages no longer receive stored secrets: the account list masks API keys and leaves
  OAuth tokens out, provider answers leave out the stored Copilot token and Kiro client secret,
  and the Runtime page reads the masked list. The media example cards hide the key in the shown
  cURL until Reveal key is pressed.
- Keys no longer reach the log: the model list cache no longer logs the client's API key, timeout,
  retry and model list errors name the provider URL without its query, and the TLS client log line
  leaves out the proxy's user name and password.
- Every redirect of a guarded outbound request (web fetch, webhooks and others) is checked again,
  and images and audio from Freepik, Haiper, Leonardo, Ideogram and Kie are downloaded through the
  same check. Gladia's result address is polled with the key only on the Gladia API, ChatGPT Web
  sends its cookie and token only to chatgpt.com, and the browser-backed web chat takes its
  answer only from the provider's own domain.
- Proxy subscriptions and the CLIProxyAPI address refuse private addresses, also when written in
  IPv6 form, and the CLIProxyAPI address is refused before it is saved.
- Music, video, search, web fetch and the other media routes use only the accounts an API key may
  use. Deleting finished batches with an API key removes only that key's batches and keyless ones.
- Answers, prompts, PDFs, tool schemas and error texts that are very long or crafted can no longer
  stall the gateway: they are read in time that grows with their length, and PDF reading and schema
  inlining stay inside fixed limits.
- An auth-file ZIP import checks each entry's size before unpacking it; audio uploads use a random
  multipart boundary; audio voice and model names refuse dot-dot spellings; a payload rule path
  through `__proto__` does nothing; model names such as `toString` are read as plain names.
- The Gemini chat address encodes the model name; the DuckDuckGo challenge runs in a closed
  sandbox; key devices show the address the gateway saw, not one from a forwarding header.

- The Inner.ai and GitHub Enterprise Copilot model lists go through the outbound check, so a
  metadata address gets no token. The separate API port passes on the caller it really saw, so a
  visitor through a tunnel is not taken for this computer, and its error answer no longer names the
  dashboard address. A failed pricing sync no longer shows source paths.
- The proxy log detail no longer shows a proxy user name, password or relay sign-in.
- Prompt compression's risk gate also protects the input of Responses requests and the text inside
  Claude tool results, and an engine never drops a span it protects.
- The injection guard also reads the input list sent next to the messages and no longer skips a
  message with an empty part. The credential masker, PII redaction, model-to-combo patterns and
  five compression engines read long crafted text in linear time.

### Fixed

- **Routing and accounts.** A round-robin step that names no account goes round all accounts
  again, also without a conversation pin. A Claude account is no longer cooled down after a 403
  about the request itself. A funded account is no longer blocked by an open credit balance with
  no limit. A per-model usage window (also Codex Spark and Antigravity families) keeps blocking
  after the 5-hour window resets. A changed key budget counts without a restart, and request
  limiters refill after a settings change. Reorder by availability no longer makes the best
  account refused. A half-open breaker gives its probe slot back; a cancelled DuckDuckGo request
  no longer counts as a failure. Dead proxies are no longer handed out from the pool.
- **Cancelled requests.** Round-robin, nested and quota-share combos, Antigravity retries, the
  stream stall timer and the Auggie CLI stop at once when the client leaves.
- **Streams and answers.** Many providers (Grok, Perplexity, ChatGPT Web, Adapta, Bedrock, t3.chat,
  Yuanbao, Zed, Command Code, Windsurf, ZenMux, Ollama, Copilot web, Microsoft 365 Copilot and
  others) now end a broken answer as an error instead of a normal stop or an empty 200. Characters
  and emoji split between two pieces stay whole (Devin, Auggie, LMArena, Grok Build). Tool-call
  arguments cut inside a string stay valid JSON; a textual tool call reaches the client once; a
  Grok answer containing `[DONE]` is no longer cut there; a stream cut inside an event no longer
  loses or repeats text when it goes on.
- **Usage numbers.** Cached tokens are counted once in Responses-to-Chat and Gemini-to-Claude
  streams, a finished Responses batch reports its output and reasoning tokens, requests per
  provider per day count every request, and the cache trend counts only its own hours.
- **Requests.** A null entry in tools, tool results or message parts, a tool name or tool_use id
  that is not text get a clear 400 instead of an internal error. A system prompt sent as text parts
  stays the instructions in Chat-to-Responses. Rate-limit reset times in RFC 3339 form are read
  correctly.
- **Batches.** A long Retry-After waits as asked, a negative one falls back to the backoff, a
  cancelled batch stops retrying its item, and old batch uploads are removed again.
- **Database.** Migration 073 runs again when it is missing from the record, and the retention
  clean-up removes old compression rows and keeps cache rows still inside the retention.
- **Sign-in and accounts.** OIDC sign-in completes again; Kiro, Kimi and GitHub device sign-in and
  Google, GitHub and Qoder token refreshes report a bad answer or a network error instead of
  breaking; an expired connection that can heal is retried.
- **Dashboard.** Many pages show the server's message instead of `[object Object]` or an error page
  (limits, settings, storage, provider nodes, file import, proxies, compatible providers). Also
  fixed: account move arrows on later pages, deleting many accounts at once, editing a relay proxy
  keeps its token, the API keys page shows the new key after regenerate, the audit date range uses
  your local time, the storage page keeps a tidy-up hour of 0, the Runtime page names model
  lockouts and shows each monitored quota, the Playground keeps cut stream lines and shows the
  right token count, and the add-provider wizard's details link opens the provider page.
- **More fixes.** Files whose name has a wide character, a quote or a line break download again;
  file and batch lists, call log capture and the combo playground answer clearly to a bad value or
  body; Improve prompt in the Playground works with the dashboard session. A rule or proxy update
  changes only the fields sent; the database settings keep the three retention periods; OpenRouter
  catalog caching and the stop wait keep working when their environment value is not a number;
  long-context and 1M-window checks follow Claude ids written with a dot; NVIDIA audio models reach
  NVIDIA under their listed id; watsonx and SAP base addresses with a query work; a tool parameter
  named `__proto__` is kept; lookups treat names like `constructor` as unknown. Compression keeps
  spaces next to code and links, keeps equal tool results, turns inline SVG into a placeholder, and
  its judge reads the final verdict line. Dashboard: Escape closes only the top sheet, a double
  Save stores a routing rule once, the year heatmap months sit right west of UTC, tooltips stay by
  their button on a scrolled page, the request log keeps an id from a link, many windows show the
  error message instead of `[object Object]`, the Codex import finds the account e-mail again, and
  MonsterAPI shows as retired.

## 1.1.7 (2026-12-05): long answers are no longer cut off, busy accounts take more at once, key groups do what they say

Updating from 1.1.6 keeps your accounts, keys and combos. Two things work differently: read
**Changed** first if you run the gateway behind a reverse proxy or have key groups with rules.

### Changed

- **Behind a reverse proxy, set `TROUTEAI_TRUST_PROXY`.** The gateway no longer believes an
  X-Forwarded-For, X-Real-IP or CF-Connecting-IP header from just anyone. Behind a proxy or tunnel
  on the same computer set `TROUTEAI_TRUST_PROXY=loopback` (a proxy elsewhere on your network:
  `private`), so the IP list, the sign-in failure limit and the audit log see each visitor's own
  address. With an IP allow list and without this setting, visitors through the proxy are refused.
- **The rules of a key group now apply to every key in the group.** A deny rule refuses that model
  to each key of the group, and allow rules make a list: a key in the group can use only the
  models an allow rule names, also when the key has no model list of its own. Before, a key
  without its own list could use every model. Keys in no group, or only in groups without rules,
  see no change.
- **Key group rules that name a provider work** (`kiro` or `kr`), also for a model sent without
  a provider. A group without allow rules no longer refuses every model of a key with its own
  list, and a change to a group counts on the next request instead of up to a minute later.
- **Model patterns of key groups are plain wildcards.** A dot matches only a dot, and a pattern
  such as `c++*` or one with many stars no longer breaks or stalls requests.
- **Accounts take more requests at once while the upstream allows it.** In a round-robin combo
  that sets no number of its own, each account starts at 3 requests at once and, while requests
  wait and no rate limit comes for 10 seconds, gets one more, up to 10; after a rate limit or a
  high-load answer it gets one fewer. You see fewer requests waiting and fewer "gateway is busy"
  answers; the Runtime page's "What it costs" card shows each account's live slots and waiting
  requests.
- **A number you set stays the most.** A combo (or the global combo defaults) that sets
  `concurrencyPerModel` keeps it as the most requests at once per account, as in 1.1.6. To let
  such a combo grow, also set `concurrencyCeilingPerModel` (at most 20) in its config.
- **Waiting requests are served in turn,** by API key and then by conversation, so one client
  with many requests no longer holds back another.
- Dependencies updated: next 16.5.0, monaco-editor 0.58.0, ws 8.23.1, playwright 1.65.2,
  better-sqlite3 13.2.0, undici 8.14.1 and others; npm audit is clean. If you use the web-cookie
  providers, run `npx playwright install chromium` again after the update.

### Safer

- The Trae sign-in return page stores a connection only when it is opened on the computer that
  runs the gateway. In a container with a published port, the Trae sign-in can no longer be
  finished that way: sign in to Trae on a gateway that runs directly on the computer.
- An image or video request to Adobe Firefly, or an address written as the IPv6 `::`, can no
  longer make the gateway fetch a private address or this computer.
- The IP allow and block list also applies to WebSocket connections (/v1/ws and the Responses
  WebSocket).
- Another web page on the same site (for example another app on localhost) can no longer send
  chat requests, upload or delete files and batches, or change your proxies through your
  dashboard sign-in. The dashboard, scripts and API keys work as before.
- Behind a reverse proxy over plain HTTP that changes the Host header, the playground chat now gets
  403, as dashboard changes to settings already did in 1.1.6. Set `TROUTEAI_PUBLIC_BASE_URL` to
  the address you open the dashboard at (for example `http://gateway.example.lan`), or have the
  proxy pass the original Host header.
- A caller can no longer get a fresh sign-in failure limit or a made-up audit address by sending
  its own forwarding header.
- An API key with only a block list (set through the API) is refused its blocked models.
- The "model not found" answer names only the combos your key may use.
- Error messages (for requests the gateway cannot read, WebSocket errors, "Repair .env") no longer
  show source paths, file paths, stack lines or internal addresses.
- A malformed sign-in cookie no longer leaves a dashboard socket open; database exports and imports
  keep their temporary copy in a private folder and always remove it.
- Wait times sent in a request (timeout_ms, poll_interval_ms) to image and video providers stay
  inside fixed bounds, and very long base URLs or key names no longer stall the gateway.
- A /v1/ws message over 64 MB closes the connection (code 1009) instead of filling memory.

### Fixed

- **A long answer on an API-key account is no longer cut off after 15 seconds.** The request
  queue's wait time now counts only the wait before a request is sent. Before, a request still
  running at 15 seconds was dropped with a 503, and Claude Code could stop with "Repeated 529
  Overloaded errors".
- **A busy combo no longer ends a coding tool's turn.** A request that waited too long gets a
  "gateway is busy" 429 with a Retry-After of at most 55 seconds, so Claude Code asks again, and the
  request is never sent afterwards. The answer counts every account and says why each cannot take
  the request now, or until when an account is at its usage limit.
- When every account of a priority combo cools down for a short while, a request waits up to 45
  seconds for the first one back instead of failing at once.
- A refused API key (401 or 403) gives its error at once and no longer blocks the token refresh of
  the provider's other accounts. A key that used its quota share no longer puts its account on
  cooldown for every other key.
- Key groups can be created again on the installed gateway (POST /api/keys/groups answered 405).
- /v1/ws and the Responses WebSocket connect again on the installed gateway.
- Kiro answers that arrive in very large pieces are no longer cut off or reported as incomplete.
- A request with an empty (null) entry in its system prompt, messages, tool results or tools gets
  a clear 400 instead of an internal error.
- Cancelling a request during a retry wait ends it at once.
- Reply ids never repeat, also when many replies come in the same moment.
- Rate-limit reset times such as "2m59.56s" are read correctly, a wait of more than 24 days is
  kept, and the "reset after" time no longer reads "NaNs".
- Qoder on Windows starts with its tools switched off again, and a settings folder with a space
  in its path works.
- The cost of reasoning models in the OpenAI format (OpenAI, Codex, DeepSeek and others) no longer
  counts the reasoning tokens twice, so a key's spending limit is no longer reached early.
- Key status: a Kiro account's quota share comes from its credit counts (500 of 1000 credits reads
  50 % used, not 500 %), and numbers from an earlier fetch are marked old with their time.
- When Kiro refuses the usage request, the last known numbers are kept and marked old, and a
  guessed quota hold based only on old numbers ends as its rule says.
- Xiaomi MiMo, xAI and the key status token total no longer count cached tokens twice.
- Ollama and DuckDuckGo AI Chat streams no longer break characters such as "é" or emoji, or lose
  a line. DuckDuckGo with tools gives a tool call as a tool call, and its own wait after a rate
  limit is kept.
- Progress events (X-TRouteAI-Progress) count every streamed piece.
- Dashboard: the Codex, Grok, Kiro, Cursor and sign-in windows and the logs, audit and cooldown
  pages show the server's error message instead of breaking; the first-start wizard can add
  Google AI; Add connection on the media provider page no longer reloads the page; deleting a
  combo forgets the account it last used; the first-password setup says "Failed to update
  settings" when it cannot save.
- The log says when a round-robin request waits for a free slot and when it got one
  (`trouteai --verbose` or `APP_LOG_LEVEL=info`).

## 1.1.6 (2026-12-04): agent steps think as much as they need, used-up accounts come back by themselves

Updating from 1.1.5 keeps your accounts, keys and combos. One combo behaviour changes: read
**Before you update** first.

### Before you update

- **A round-robin step that names no account now uses every account of its provider.** Such a
  step becomes one target per switched-on account on each request: new conversations spread over
  the accounts and each keeps its account. Before, the provider's own account choice picked one
  account for it. Combos with one pinned step per account work as before.

### New

- **A round-robin combo over all accounts of a provider needs no step per account.** Add one step
  with the model and no account: an account you add later is used by the combo without a step of
  its own, and a conversation stays on its account as with pinned steps.
- **The accounts page and the combos page say which account has quota.** Each account says "Has
  quota", or "Out of quota · back in 28 days" when its quota is used up, and each combo says how
  many of its accounts can answer now ("2 of 3 accounts can answer now").
- **A conversation that moves to another account says so in the log,** in one line, because its
  prompt prefix is paid once more on the new account.

### Fixed in this release

- **A step between tool calls no longer thinks as long as the first one.** Every request to a
  Claude model on Kiro tells the model how long it may think: 8 000 tokens at effort low, 16 000 at
  medium, 32 000 at high, 64 000 at xhigh and 120 000 at max. A request whose last message holds
  only tool results (each step of Claude Code between two tool calls) got the same length as the
  person's own message, and in a long conversation the model used much of it again before each
  small command: up to 34 000 output tokens and ten minutes for one step at xhigh. Such a step now
  asks for a quarter of its effort's length, at least 4 000 and at most 16 000 tokens (xhigh
  16 000, high 8 000). The first request after your message keeps the full length, and the effort
  itself is sent unchanged. `TROUTEAI_KIRO_SHORT_TOOL_TURN=0` gives every step the full length
  again.
- **The thinking length fits the room of the request.** As on Anthropic's own service, thinking
  now counts toward the client's `max_tokens`: the length asked is never more than `max_tokens`
  less 1 024 tokens for the answer. Before, a request with `max_tokens` 1 200 at xhigh could think
  through all of it and end with an empty answer.
- **An account without quota comes back by itself at its reset.** Kiro's "You have reached the
  limit." (402 `MONTHLY_REQUEST_COUNT`) marked the account "out of credits", a mark nothing
  cleared, so it stayed out after its quota came back. Now the account gets no request, wait or
  retry until its reset: until the reset date Kiro's usage answer gave, or, when that date is not
  known, for 24 hours, after which Kiro's usage answer is asked for that account before any
  request may go to it. The hold lasts across a restart, and the account is used again after it
  without a restart. Accounts that 1.1.5 marked this way are asked about at the next start.
- **All accounts used up is said at once, with when one comes back.** When every account of a
  combo was out of quota the client got 503 "overloaded", and Claude Code retried it for minutes.
  It now gets at once a 429 that says the accounts have reached their usage limit and when the
  next one is usable, with `Retry-After` and, for a wait over a minute, `x-should-retry: false`,
  so Claude Code stops with that sentence, as for a refused key.


## 1.1.5 (2026-12-04): thinking shows as it comes, Claude Code goes straight to Kiro

Updating from 1.1.4 keeps your accounts, keys and combos. A few defaults change: read **Before
you update** first.

### Before you update

- **Keyless providers are off until you switch them on.** A provider that needs no key (under No
  Auth Providers on the Accounts page) used to be on by itself, so a bare model name could be sent
  to it although you had never chosen it. Now it is used only after you press Enable for it, or
  when you have an account row for it; saving a list of blocked providers, for example from an
  older dashboard tab, never switches one on. At the first start of this version, the keyless
  providers that one of your combos names are switched on once, so those combos keep working.
  After that, the combo builder offers a keyless provider only once it is switched on. If you used
  a keyless provider only by a bare model name, press Enable for it once.
- **Only a fixed list of the upstream's answer headers is passed on:** the request id
  (`request-id`, `x-request-id`), `retry-after`, `x-should-retry` and the rate-limit figures
  (`anthropic-ratelimit-*`, `x-ratelimit-*`). Any other header an upstream sends, such as an
  organization or workspace id, its server name or its timings, no longer reaches the client,
  from any provider. The gateway's own `x-trouteai-*` headers are unchanged.
- **A round-robin combo waits instead of moving a conversation.** A turn of a known conversation
  now waits for its own account, and a request whose every account is cooling down waits for the
  first one back, all inside one budget of 45 seconds (see Fixed). The queue time-out of a combo
  now defaults to 45 seconds instead of 120, so a "busy" answer (429 with `Retry-After`) comes
  after 45 seconds; a combo with its own queue time-out keeps it. The same default is the slot
  wait of a priority combo whose accounts have a limit of requests at once. An error about the
  request itself (see Fixed) is no longer tried on the other accounts of a round-robin combo.
- **The data folder is readable by its owner only.** On Linux and macOS the gateway now makes its
  data folder readable only by the user it runs as, and the files it creates there (database,
  logs, backups, call logs) too. Files already there keep their mode, inside the closed folder. A
  folder that belongs to another user is left as it is. On Windows its access list decides, as
  before.
- **Thinking on Kiro arrives while the model thinks.** A client that showed nothing until the
  answer began now shows the thinking as it is written. When an attempt is asked again (see
  Fixed), its thinking stays on screen and the new answer follows in the same message; in 1.1.4
  that thinking was dropped. Since the thinking has already reached you, a Kiro step of a combo
  that refuses after thinking, for any reason other than the one the gateway asks again for, now
  gives its refusal to the client instead of handing the request to the next step.
- **`TROUTEAI_KIRO_CLAUDE_DIRECT=0` brings back the old route, not 1.1.4.** It sends Claude
  Messages clients on Kiro through the OpenAI format again, so what the direct path brings (under
  New) is gone: Claude Code's own `max_tokens`, failed tool results marked as failed, blocks one
  after the other, a cut tool call stopping as `max_tokens`, and "prompt is too long" for
  compacting. Every other fix of this release stays, the live thinking too. OpenAI-format clients
  are not touched by the switch.

### New

- **Claude Code on Kiro goes straight to Kiro.** Before, a Claude Messages request to Kiro was
  turned into the OpenAI format, and Kiro's answer turned back again. Now both go directly
  between the Messages API and Kiro. Claude Code's own `max_tokens` is applied (the old route
  used a limit of its own). A tool result that failed reaches the model as failed; it read as a
  success. Thinking, text and tool calls come one block after the other, and tool input streams
  in pieces with ids of the form Claude Code expects. An answer that a limit cut or that Kiro
  refused stops as `max_tokens` or `refusal` also when it holds tool calls, so a half-written tool
  call is not run. When the conversation is too long for Kiro, Claude Code gets "prompt is too
  long" with token numbers and compacts it by itself. The switch to go back is described above.
- **Opper** can be added as an account with its API key.
- **The log shows what a Kiro answer cost:** one line per answer with the credits Kiro counted
  over every attempt, naming each model the answer asked, in order. It is never sent to the
  client.

### Fixed in this release

- **Long thinking on Kiro is shown as it comes and is no longer cut.** The gateway held Kiro's
  thinking back until the answer began, to catch a refusal first: the coding tool saw nothing, or
  only keep-alive pings, for as long as the model thought, and then all of it at once. The
  gateway's limit for a first answer counted that whole time, so in a combo an answer whose
  thinking ran longer than about five minutes was cut, started again from the beginning, and
  then failed at about ten minutes. Now the thinking reaches the client piece by piece as the
  model writes it, for Claude and OpenAI-format clients, and the limits for a first answer end at
  its first piece. A combo no longer holds Kiro's thinking back either.
- **A refusal or a break after thinking is asked again, in the same message (Kiro).** When Kiro
  refuses after thinking (the "reasoning_extraction" refusal of 1.1.4), the gateway asks the same
  model again without the line that asks it to write out its reasoning, and when that is refused
  or cannot be asked, the fallback model. When the answer breaks off while only thinking has been
  shown (an overload, an error from Kiro, a cut connection), it asks once more as sent, then the
  fallback model. The answer then goes on in the same message, also on a turn that carries only
  tool results. An error reaches the client only when every ask fails.
- **A round-robin combo keeps a conversation on its own account.** When its account was full or
  met a short rate limit, a conversation moved to another account, where its prompt cache is not
  warm, and when every account was cooling down the client got an error. Now, inside one budget
  of 45 seconds, a turn waits for a slot on its own account, waits out a rate limit that ends
  within 20 seconds, and, when every account is cooling down, waits for the first one back. Past
  the budget the client gets "busy" as a 429 with `Retry-After`, saying how long it waited and
  whether the slots are in use or paused after a rate limit. An account whose key is refused or
  whose usage is used up is left at once, as before.
- **A round-robin combo whose accounts are all rate limited asks them sparingly.** When it gives
  up, the client gets a 429 (never a 503) whose `Retry-After` is the first reset still ahead, at
  least 1 second, and a reset beyond the 45 seconds is answered that way at once. A request
  that waits asks an account that refused it for a rate at most twice more, each wait at least
  twice the one before, so one request makes at most three calls to an account. After such a
  refusal the combo sends that account, for a minute, no more requests in a stretch of time than
  it took before it refused; a request that would go over waits or goes to another account.
- **An error about the request itself is not tried on every account of a round-robin combo.** A
  400, 413 or 422 that is not about the model, a parameter or the conversation's length, a 403
  from a Claude account that is not about the account, and a request the gateway refused before
  sending (such as a model name it cannot serve) now go to the client at once. The conversation
  keeps its account; before, the request was tried on the other accounts and the conversation's
  account could change.
- **Each Claude Code session keeps its own account in a round-robin combo.** A conversation was
  known by its first message, so two sessions that started alike shared one account, and a
  session could change account after a compact. Now the gateway uses the session id Claude Code
  sends, and its sub-agent id, so each session and each sub-agent keeps its own account. The
  session's title and other helper requests go to the same account as the session.
- **A conversation that went through Kiro goes on on a Claude account.** A thinking block without
  a signature, such as the first attempt's thinking that stays when a Kiro answer is asked again,
  made a Claude account refuse the conversation on every later turn with "Invalid signature in
  thinking block". The gateway now never sends a thinking block without a signature to a Claude
  account, subscription or API key; signed blocks are sent as they are. The recovery after a
  refused signature now also covers a Claude API key, as it did a subscription.
- **Thinking switched off stays off on Kiro.** With thinking off in Claude Code, and for its
  session titles, Claude Code also sends an effort, and the gateway read that as a request to
  think at that effort. Kiro cannot switch thinking off entirely, so the gateway now asks for the
  least: low effort, thinking not shown, and no line that asks for thinking.
- **After a tool call, Kiro no longer takes the time stamp for your message.** The gateway adds a
  line with the time to the message it sends Kiro. On a turn that carried only tool results, that
  line was the turn's whole text, and the model could read it as your message and take the turn
  as one with no question in it. Such a turn now carries no time line.
- **Nothing of the conversation is dropped on the way to Kiro.** Kiro has no place for some kinds
  of content, and the gateway left them out without a word: search results, MCP tool calls and
  their results, code execution results, compaction summaries, container uploads, and tool
  results whose call had been compacted away. They now reach the model as text. A tool call you
  stopped reached the model as a call that succeeded with no output; it now reads as
  interrupted. Anthropic's bash and memory tools, sent by their type only, reached the model
  without parameters; they now have them. Tool parameters that point to shared definitions, or
  that are optional, lost their type; they now keep it.
- **Your message reaches Kiro as you wrote it.** Its leading indentation and closing newline were
  cut; they are now kept. The first request of a running session after the update sends its
  earlier turns that way too, so that session's prompt cache starts cold once.
- **A tool choice reaches Kiro.** A forced tool, "any tool", "no tool" and "one tool call at a
  time" were dropped, because Kiro has no field for them. The gateway now adds one line to your
  message that asks for it; a forced call is asked for alone, with no text before or after it.
  Whether the model follows the line is the model's part.
- **An emoji near the 4000th character of a first message no longer breaks the session (Kiro).**
  When such a character fell exactly at that point, every request of the session failed with a
  server error.
- **A model name Kiro cannot serve gets a 404 that names it, and no account is touched.** A name
  such as `auto-kiro`, an `-agentic` or `[1m]` id, or a `-thinking` id of a model without thinking
  was answered 500, and every account the gateway tried was put on cooldown as if it had failed.
  Now the answer is 404 `not_found_error` with the name, nothing is sent upstream and the accounts
  stay as they were. Any request the gateway cannot prepare, for any provider, is answered 400
  and marks no account.
- **A model the provider does not have is a missing model, not a usage limit.** A 404 from the
  provider cooled down the whole account for two minutes: the next request for that model got
  "reset after 2m", through a combo a 429 "usage limit", and the account's other models failed
  too. Now the client gets the provider's own 404, the account keeps serving its other models,
  and a model that nothing of yours serves answers 404 "Model not found".
- **A tool whose name is longer than 64 characters is called by its own name.** Kiro takes names
  up to 64 characters, so the gateway shortens longer ones (long MCP tool names). The answer
  carried the shortened name back, and the coding tool called a tool it does not have. Now the
  name comes back as sent, for Claude and OpenAI-format clients, streamed or not, also with the
  direct path off. Earlier calls in the conversation are sent to Kiro under the name the tool list
  gives, whether the history holds the long name or the shortened one, so a conversation that
  used such a tool goes on on either path.
- **Claude Code's words reach a Claude subscription as you wrote them.** The gateway slipped an
  invisible character into some words, such as "declined" or "cursor", in the system prompt, the
  messages and the tool descriptions. It no longer does that for a request from Claude Code;
  other clients are handled as before.
- **Errors from a Claude account reach you as Anthropic sent them.** A 403 about the request
  switched a subscription account off, a 413 was retried several times, and errors came back
  rebuilt with another type and text and without the request id. Now a 403 or 413 about the
  request is answered at once as sent, the account is kept, and errors keep their type, message
  and request id. A 403 that says the organization or account is disabled still takes the
  account out. A refused account's 401 now says that the account must be connected again in the
  gateway's dashboard, and that the key used for the gateway is fine.
- **Nothing of a Claude request or answer is lost on the way.** With a Claude API key, search
  results, container uploads and other message blocks were dropped, and `max_tokens` was capped
  at 65536; blocks now reach Claude as sent, and `max_tokens` up to the model's own limit (128000
  on Opus 5.5) is sent as asked. A request with MCP servers now carries the MCP beta the client
  sent. An answer that is not streamed keeps the full usage (cache parts by 5 minutes and 1 hour,
  server tool counts, service tier), as a streamed one does. A stream event of a kind the gateway
  does not know reaches the client whole instead of as an empty line.
- **An error in a streamed answer ends it.** A Claude-format client got the error, a second error
  and an end event; now the stream ends at the one error, also when it comes before any content.
- **Smaller fixes in Kiro answers.** A length cut no longer ends on half an emoji. The input count
  is no longer 0 when Kiro reports none. A damaged answer is no longer shown as complete: it ends
  as cut, and is asked again while only thinking has been shown. Text that merely shows an
  `<invoke>` tag stays text for Claude models instead of becoming a tool call.
- **A wrong gateway key fails at once in Claude Code.** The gateway's own 401 and 403 for a client
  key now say `x-should-retry: false`, so Claude Code stops instead of retrying for minutes.
- **A gateway key can no longer use the gateway's test headers.** The header of the combo live
  test switched the circuit breaker, cooldowns, quota rules and off switches out, and
  `x-trouteai-connection` picked the account, for anyone with a gateway key. The live test now
  counts only from the gateway itself, and the account header also from the dashboard and a
  management key; on a client's request both are ignored.
- **When nothing can answer, the error says why:** that every account is cooling down and when the
  first one is free again, that the gateway's own time limit for a first answer was reached, or
  how many accounts were tried.
- **The usage page shows a real time to the first token** for streamed answers; it showed the
  whole answer time. Thinking counts as the first token.
- **After `trouteai reset-password` the new password works at once.** A sign-in could fail for a
  few seconds after the reset.
- **A client that stops reading a streamed answer through a combo lets the upstream answer go at
  once.**
- **With PII redaction off (the default), requests are no longer copied and scanned** on the way.

Updated: ws 8.23.0, minimatch 11.0.10 and cross-spawn 7.1.2.

## 1.1.4 (2026-12-02): Claude Code sessions keep going

### Fixed in this release

- **A long thinking block no longer ends a Claude Code session (Kiro).** With thinking on, Claude
  Opus 5.5 on Kiro sometimes thought for a long time and then refused to answer ("safeguards flagged
  this message ... reasoning_extraction"). Claude Code showed that as an error and ended the
  session. The gateway now holds the thinking back until it is clear an answer follows. When such a
  refusal comes instead, it asks the same model once more without the line that asks it to write out
  its reasoning (and, if that is refused too or cannot be asked, for example at a limit, the
  fallback model), and you get that answer. The refused attempt's thinking is dropped, so you see
  only the thinking of the answer you get, and it appears when it is complete rather than piece by
  piece. A refusal of any other kind still reaches the client as a refusal.
- **A refusal with no answer is a finished turn, not a server error.** When a model refused and
  wrote nothing, the gateway answered 502 "empty response", and Claude Code retried it again and
  again for minutes. It now reaches the client the way the Claude service sends it: a finished
  turn that stops with `refusal` (`content_filter` for OpenAI-format clients), streamed or not,
  from an Anthropic or an OpenAI-format upstream. Claude Code then says the model declined, at
  once. In a combo, a step that refuses, also after thinking, hands the request to the next step
  first, and the refused step's thinking is not sent; only when no step answers is the refusal
  sent. An answer that is really empty is still an error, as before.
- **A refused key is an authentication error, every time.** When a provider refused an
  account's key, the first request got 401, but the next ones got "no active credentials" or
  "overloaded", so Claude Code kept retrying for minutes. Every request now gets 401
  `authentication_error` (with `x-should-retry: false`) while that account's key stays refused,
  and Claude Code stops at once and says it failed to authenticate. When a global fallback model
  is set, it still answers for a combo whose accounts all have a refused key, as it did before.
  A rate limit from an OpenAI-format provider now keeps the provider's own `retry-after` (it was
  cut to a few seconds), so a client waits as long as the provider asked.

## 1.1.3 (2026-12-02): streamed answers keep their spaces

### Fixed in this release

- **Words no longer run together in streamed answers.** When the model sent the space between two
  words, or the blank line between two paragraphs, as a piece of its own, the gateway threw that
  piece away, so Claude Code and other clients showed "bandho" for "band ho" and paragraphs glued
  together. It happened in the Claude and the Responses formats, most often with Kiro, which sends
  such pieces often. Every piece of the answer now reaches the client as the model sent it. A
  blank line that comes before the answer's first words, or before a tool call, is held back
  until real text follows, so no answer part made only of spaces is sent; the Claude service
  refuses such a part when the client sends the conversation back.
- **An answer that names the thinking tag is no longer cut off (Kiro).** Claude on Kiro writes its
  reasoning inside a thinking tag before the answer. When the answer itself later wrote that tag,
  for example while explaining code that reads it, the gateway took everything after it for
  reasoning, and the visible answer stopped in the middle of a sentence. Once the answer has
  started, the tag is now part of the answer.

## 1.1.2 (2026-12-01): the command token works on Windows

### Fixed in this release

- **Hoprig's set-up and `trouteai key create` work on Windows.** Both show the gateway that they
  run on the same computer with the command token, the secret in the `cli-token` file of the data
  folder. On Windows the gateway refused that token every time (HTTP 401), so Hoprig's set-up
  stopped with "did not let Hoprig look at its keys" and `trouteai key create` made no key. The
  gateway uses the token file only when no other user can read it. On Windows the file's mode bits
  say nothing about that (Node reports every file there as readable by everyone), so that test was
  meant to be skipped there, but the release build had answered "which system is this?" on the
  computer that built it, a Linux one, and the test ran on Windows too. The gateway now asks when
  it reads the file. On Linux and macOS the rule stays: a token file that other users can read is
  still refused and replaced. On Windows the file is protected by the access list of its folder,
  which by default is in your own user profile. The server's own rule for the data folder had the
  same fault (on Windows it skipped `%APPDATA%\trouteai`); the start scripts always hand it the
  folder, so it did not show, and it now gives the same folder as the `trouteai` command.
- **Other places the build had answered for Linux now ask too.** On Windows a restart from the
  dashboard restarts the gateway instead of ending it, plugins start (they need `SystemRoot` and
  `windir`, which they were not given), cursor-agent's installed version is read from its Windows
  folder, and the machine id is read from Windows, so the id part of keys made from now on changes
  once (keys made before keep working). On macOS Cursor's auto-import tries each of its known
  places, and the machine id is read from the system there too, so the id part of keys made from
  now on changes once on macOS as well (keys made before keep working).
- **A request the token counter could not count is now in the log.** When the database stayed
  locked longer than its wait, the per-key token counter dropped that request's tokens without a
  word; it now writes one line, `Failed to save token-limit usage: …`, without the key.

## 1.1.1 (2026-12-01): usage is no longer lost when two processes write at once

### Fixed in this release

- **Every request is in Usage once, also when two processes share one data folder.** That
  happens during an update that starts the new gateway before the old one has ended, when the
  `trouteai` command writes while the server runs, or on a hosting panel that starts two workers.
  Most of the lost rows failed with `SQLITE_BUSY`: the read-then-write of a usage row gave up
  at once when another process had just written, instead of waiting its turn. It now takes the
  write lock first and waits (up to 2 seconds, as every other write does).
- **Two requests that end in the same millisecond are two rows.** A usage row is now kept apart by
  the request's own id, so two different requests with the same model and the same token counts
  are no longer taken for one (the likely cause of the lost rows that showed no error). The same
  request recorded twice is still one row. Rows written before this release have no id and read as
  before.
- **Token limits count every request.** The per-key token counter had the same read-then-write;
  with several processes some requests were not counted, so a key could go past its limit. It now
  waits for the lock too. Rejected requests (a provider paused, a combo with no target left) get
  their own row each.
- **The password reset of the `trouteai` command waits for the server.** With Bun or the SQLite
  driver built into Node, the reset could fail at once when the server was writing at that
  moment; it now waits up to 5 seconds, as it already did with better-sqlite3.

Measured with a new check that starts four processes writing one database at once: before, 142
of 240 usage rows and 1,365 of 1,680 counted tokens; now 240 of 240 and 1,680 of 1,680. With one
process nothing else changes: the same answers and limits.

## 1.1.0 (2026-11-29): a new look, a menu of ten, plain words, true cache figures

This is more than a patch: every page is drawn again and the words are new. Your accounts, combos, keys, password and settings are kept on update, and every old
address still opens its page. Menu presets are gone: a menu choice now covers the ten items only,
and the simple menu of 1.0.12 and 1.0.13 now shows all ten.

### The new look

- **A menu of ten.** Home, Accounts, Keys, Combos, Usage, Logs, Limits, Costs, Health and Settings.
  On a phone the bar shows five of them and a **More** tab that lists the rest and finds any page or
  tab by name. The wide menu shows the same ten.
- **Every other page lives inside one of the ten, as a tab or a row.** Activity, Audit log, Proxy
  log, Console and Timeline are tabs of Logs. Combo health, Cache health (now one page with
  Cache) and Provider stats are tabs of Usage. Utilization and Quota sharing are tabs of Limits.
  Prices and Budgets are tabs of Costs. Runtime is a tab of Health. Endpoint, Live view and Try a
  route belong to Home and Combos, Proxy is a row of Settings, and Settings is one page with three
  open groups.
- **Old addresses and bookmarks keep working.** The old Usage address opens Usage (its limits tab
  opens Limits); every other old address lands on its page or the tab that took it.
- **One look for every page.** Shared parts: a page head that shows the title once, titled groups
  of rows, number tiles, switch rows, field blocks, closed folds for developer detail, and tables
  that scroll inside their own box on a phone. Press areas are 44 px high on touch, tabs scroll
  and show where there is more, and the dark and light button is in every head. The Playground
  fits the phone screen.
- **Plain words.** About 1,800 texts were rewritten and about 230 added, for a person, not a programmer: one word for a
  limit, one for answer time, strategies named plainly with the technical name small beside them,
  and no storage or format code on the pages.

### The cache, told truly

- **The cache figures are only what the upstream reported.** In Claude-form answers made from
  an OpenAI-form or Gemini upstream, when the upstream says nothing about its prompt cache, the
  answer carries no figure (null) instead of a made-up 0, and a header of the gateway's own
  (`x-trouteai-prompt-cache`) says whether the upstream reported it. On a streamed answer the header
  says `at-end` and the last event of the stream carries the figures. When the upstream does
  report, the figure is passed on in whichever form it used. The web search stand-in (for a
  provider without native search) still counts 0.
- A conversation keeps one account and an unchanged prompt prefix, so a warm cache stays warm
  (checked with three accounts and three conversations).

### New

- **`GET /api/health/ready`** says truly whether the gateway can answer a request now, without
  sending one: starting, stopping, database, no account, every account unavailable, or the model's
  provider has no usable account. It is open and shows only counts.

### Fixed, found by a real run

- **After a 429 the answer tells the true wait.** The wait in `Retry-After` and "reset after" is
  now the longer of the model's pause and the account's pause, so a client that waits as told is
  not refused again.
- **A combo asked for as `name[1m]` is found.** Before it answered "Unable to determine provider".
- **A name nobody serves is answered in one sentence.** A Claude fallback name that no combo or
  account serves now answers 404 with your combos listed, not a message naming providers you never
  added.
- **An image to a model of your own compatible account is sent.** Before, the combo refused it as
  "no model accepts images" because the gateway has no vision flag for a model it does not know.
  The upstream still says no if it cannot see. The hint now says what to change.
- **No account, no auto combos listed.** `/v1/models` no longer lists the built-in auto combos when
  there is no account that could answer them.
- **Health no longer says "All systems operational" with no account** or with issues listed
  below. It says "No account yet", "No account can answer right now" or how many things need a
  look.
- **A cut answer is told in plain words** ("The account closed the answer early"), without the
  internal code.
- **The request log line shows the name of the account's address**, not its internal id in capitals,
  and a combo's diagnostics name the provider of an account that is used up.
- **The old Usage address** opened Logs; it now opens Usage.

Faster than before, and what is still so: the gateway now does less work for every request. It no
longer rebuilds the price list and the model capabilities for each request, it keeps its database
statements instead of compiling them again, and it no longer reads the feature-flag settings, the
synced model capabilities and an unchanged circuit-breaker state, or writes that state, again for
every request. No answer, limit decision or recorded value changes. Measured on a test server with a
stand-in upstream that answers in about 2 ms: the time to the first byte of a request alone fell from
about 35 to 47 ms (1.0.13) to about 29 to 39 ms, and with twenty requests at once the average first byte
fell from about 670 to 830 ms to about 380 to 490 ms. Still so: one process works requests off one
after another, about 30 ms each, so with twenty clients at once the first byte can take up to about
half a second. The provider's own answer time (often seconds) is not the gateway's and is not changed.

## 1.0.13 (2026-11-27): easier pages, a sign-in link, a stricter local rule

Version 1.0.12 was tagged but never published: its release stopped at a failing test, so
everything below is new in 1.0.13.

### Fixed in this release

- **The sign-in link names the port the gateway listens on.** When the configured public address
  pointed at this computer (`localhost` or `127.0.0.1`) with another port than the one the gateway
  listens on, for example a leftover `http://localhost:20017` while it runs on another port, the
  link led to a dead address. It now uses the listening port. A real public address is unchanged.

### Easier to use

- **A menu of six.** The side menu now shows six pages: Home, Accounts, Combos, API Keys, Usage and
  Settings, with no group headings and no search box. **Show all menus** adds the Status pages
  (Activity, Health, Runtime and Playground).
- **A first run that says the one next thing.** The sign-in page shows only the sign-in box. An empty
  Home is a title and one **Add account** button; once you have an account, Home shows the address,
  a key to make and the model to copy under **Connect a coding tool**. The old Get started card is
  gone, and so is the Quick Start switch in Appearance.
- **Accounts first.** The old Providers pages are now **Accounts**: one row per provider you use with
  a plain status (connected, needs attention, not tested yet), the full catalog behind a closed
  fold, and one **Add account** button. A provider page has one add button, one-line empty states,
  and the model switch and the less used options in closed folds. An account that was never tested
  shows as connected, not as an error.
- **Usage in tabs.** Overview, Requests and Costs share one tab bar and one range selector, with
  the less used parts behind a closed **More** fold. Empty pages are one line, and the console and
  tables fit a phone.
- **Combos and API Keys.** One head, one create button (also when the page is empty), a closed
  **More** fold, rows that fit a phone and a filter that only shows when you have many keys. A combo
  of API-key accounts no longer shows **Needs attention** only because no quota figure exists, and a
  priority combo is not flagged for sending to its first step.
- **Phone first.** Menu entries, breadcrumb links and filter chips are at least 44 px high, and
  Playground chat uses the full width.
- **Clearer words.** Pages say Account instead of Provider and Connection, and the example model
  in Endpoint is written as provider/model.

### Added

- **A list of providers for programs that manage the gateway.** `GET /api/providers/catalog` (the
  command token or a key with the manage scope) lists every provider with how an account is added:
  by key, by device code, by a link and a pasted code, or only in the gateway's own page.
- **A one-time sign-in link.** `POST /api/auth/link` (same rights) answers a link that signs in once
  within 60 seconds and opens the dashboard, so a program does not need the password.

### Security

- **A public address is always treated as from outside.** A request counts as coming from this
  computer only when it arrives over this computer's own loopback, names a loopback address as its
  Host and carries no forwarding header. A tunnel or proxy on the same computer that passes on a
  public name is therefore treated as remote and stays behind the sign-in. Using the dashboard at
  `localhost` or `127.0.0.1` on the computer itself works as before.

### Fixed

- **A removed key stops working at once.** Before, a key that was deleted, switched off or banned
  was still answered for up to a minute, until a restart in some cases, because each part of the
  server kept its own copy of the key cache. Now it is refused on the very next request.
- **The Restart button brings the gateway back.** Started with the `trouteai` command, the gateway
  now starts again on the same port after Restart, also on Windows (before, it only stopped). Started some other way
  (for example `node app.cjs`), Restart says that nothing would start it again and does nothing;
  set `TROUTEAI_RESTART_SUPERVISED=true` when a hosting panel or a service manager restarts it for
  you.
- **A copy installed by one user starts for another.** Before, a copy installed globally by root
  and started by a normal user said it was ready and answered an error to every request. The
  release no longer needs any link made at install or at start. A copy that still cannot be set up
  stops with one sentence that says what to do.
- **A response id is never repeated.** The id the gateway makes when a provider sent none could
  repeat for two answers in the same millisecond. It now has a random part.

### Docs

- `HOST` is empty by default (only this computer), as the command line says; the README now says so,
  and it explains the way out of an EACCES error, how to read the first password and how to make a
  key with `trouteai key create`.
- An install test (`tests/smoke/install-e2e.mjs`) installs the packed build the way the README says,
  starts it, makes a key, asks the model list, stops it, and checks an upgrade from 1.0.10 keeps the
  providers, keys and password. A workflow runs it on Ubuntu, macOS and Windows.

Updating from 1.0.11 changes nothing in your accounts, keys and combos; only the pages look different.

## 1.0.11 (2026-11-25): a priority per key, conversations kept together

- **A default priority per API key.** On a key's page in **API Keys**, choose whether its requests
  wait as interactive, normal or background when a combo is busy. A request's own
  `x-trouteai-priority` header still wins. Keys you already have stay normal, so nothing changes
  until you pick something else.
- **A Responses conversation stays on its account.** A turn that sends only its new input with
  `previous_response_id` now goes to the account that gave that earlier answer, so the
  conversation and its prompt cache stay together. Before, such a turn could land on another
  account. An id the gateway does not know is placed like a new conversation.
- **A new conversation no longer starts on an account whose quota is used up.** It starts on an
  account that can answer. Before, the gateway could pick the used-up account first and only then
  move on.

Updating from 1.0.10 changes nothing in your providers, keys and combos.

## 1.0.10 (2026-11-25): steady under load, honest answers, the prompt cache kept

### Under many requests at once

- **A round-robin combo waits fairly instead of refusing.** Requests for a combo whose accounts are all busy wait
  in one queue for the first free slot (up to two minutes), then get a clear "busy" answer with the seconds to
  wait. Before, a request could be refused while a slot was free. A request can carry the header
  `x-trouteai-priority` to wait in front.
- **A new conversation starts on the least busy account** that can be used, and keeps that account, so the
  provider's own cache keeps working. Before, one account could carry most conversations while others idled.
- **A provider's "high load" answer** is tried again only when nothing of the answer had been sent yet; a
  conversation stays on its account. The account is no longer marked unavailable for it.
- An account of a round-robin combo is used again as soon as its usage limit resets.
- **The runtime page shows what runs and what it costs**: per account and per API key, live.

### The prompt cache

- Clients that speak the OpenAI chat or Responses dialect to the Claude API-key provider keep the prompt cache,
  and every dialect is told how much was read from and written to the cache.

### Answers you can rely on

- A request gets the model it asked for or a clear error; response headers name who answered and whether a
  fallback happened. `count_tokens` returns its own count or a labelled estimate. A missing or false `stream`
  flag returns one JSON answer in every dialect. `/v1/models` lists only what routes, with limits and
  capabilities. An image reaches every model that can see it.
- A usage limit is a 429 with its reset time; an outage is a 5xx, never a 429.

### Security and running

- The command key is a secret file only you can read, no longer derived from a machine id. TRouteAI listens on
  this computer only unless you choose otherwise, accepts both API key headers, shuts down cleanly, and runs
  nothing while idle that need not run.

Updating from 1.0.9 changes nothing in your providers, keys and combos.

## 1.0.9 (2026-11-13): first stable release

TRouteAI is now **stable**, and its source code is public at
[github.com/allswebtech/trouteai](https://github.com/allswebtech/trouteai).

Versions 1.0.0 to 1.0.8 were **beta** releases. They were published on npm while the project was
still being finished and tested in private. 1.0.9 keeps the behaviour of the last beta (1.0.8),
which is what the beta period tested: updating from 1.0.8 changes nothing in how your providers,
keys and combos work.

### Highlights

- **Stable.** The beta period is over: this is the version to use every day. An update keeps
  your data: database changes only add to it, and a backup is made before each one.
- **Open source.** The full source is public under the MIT license. Bug reports, ideas and pull
  requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through a
  private form: see [SECURITY.md](SECURITY.md).
- **Tests anyone can run.** The repository includes the test suite. It runs on your own
  computer with fake providers, without any account or API key (`npm test`).

### Changes

- The npm page links to the source code and the issue tracker.
- Hosting on SixPanel is now one step: create a website **From an npm package** and type
  `trouteai`. The package carries its own settings for SixPanel (start command, health check,
  kept data folder, generated secret keys), and new versions arrive with one press of **Deploy**
  or by themselves.
- The README has a short guide for other hosting panels.

### Fixes

- Provider logos drawn in one colour only (OpenAI, Anthropic, xAI and others) are now visible in
  both the light and the dark theme.

### What the stable release includes

- One API for every provider: OpenAI format (`/v1/chat/completions`, `/v1/responses`,
  `/v1/models`, embeddings, images, audio) and Anthropic format (`/v1/messages`).
- 290+ built-in providers by API key or account sign-in, plus any OpenAI- or
  Anthropic-compatible server.
- Combos: one model name that tries several provider models, with 19 routing strategies and
  fallback on errors and usage limits.
- Usage-limit routing: an account whose limit is used up is skipped until it resets.
- Made for coding agents such as Claude Code and Codex CLI: model discovery, effort and
  thinking settings, web search, PDFs, and context-limit errors the agent recovers from.
- A dashboard with light and dark themes, API keys, usage analytics and request logs.
- Secure by default: a random first password, API keys required, provider credentials encrypted
  at rest, no telemetry.

## Beta releases

### 1.0.8 (2026-11-11)

- Claude clients can use web search and web fetch on providers that have no search of their own.
- PDFs reach Kiro models as text; scanned pages go along as page images.
- Thinking is kept between turns on Kiro, and structured output works there.
- Token counts for Claude models are close to the real numbers.
- An answer that fails or is cut off midway comes back as an error the client retries, never as
  a finished answer.
- A combo of several accounts keeps working when one account reaches its limit.

### 1.0.7 (2026-11-10)

- Anthropic-format answers follow the Messages API more closely: stop sequences, `max_tokens`,
  message ids, cache counters and the error format.
- A model refusal is passed on as a refusal, not as a server error, and a fallback model answers
  once. "Thinking off" is honoured.

### 1.0.6 (2026-11-10)

- Kiro accounts work again after Kiro's client update.
- A rejected Kiro token no longer blocks the account.
- Effort and thinking settings reach every Kiro model that supports them.

### 1.0.5 (2026-11-08)

- Usage-limit routing: an account whose 5-hour, weekly or daily limit is used up is skipped
  until it resets, in every combo strategy.
- A conversation is never shortened silently. A request that is too long gets the error Claude
  Code and Codex CLI recover from.
- SixPanel deploys the prebuilt package; nothing is built on the server.
- A quieter log, an "only combos as models" option, and the dashboard and API ask search engines
  not to index them.

### 1.0.4 (2026-11-06)

- New dashboard design, in English.
- Stricter content security policy; sessions end on logout and on a password change.
- Every step of a combo has its own ON/OFF switch.

### 1.0.0 to 1.0.3 (2026-11-03 and 2026-11-04)

- The first packages: a prebuilt app and the `trouteai` command with `config`, `reset-password`,
  `update` and `uninstall`.
- Security and stability hardening: the real client address behind a proxy, graceful shutdown,
  protection against requests to private addresses, token limits per minute and per day.
- Models can be switched ON and OFF; an OFF model is refused on `/v1` and in combos.

These early betas are no longer on npm.
