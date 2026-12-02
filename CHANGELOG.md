# Changelog

What changed in each TRouteAI release. Update with `trouteai update`; on a hosting panel,
deploy again.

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
