---
paths:
  - "open-sse/**/*kiro*"
  - "open-sse/**/*Kiro*"
  - "open-sse/translator/request/openai-to-kiro/**"
  - "src/**/*kiro*"
  - "src/**/*Kiro*"
---

# Kiro provider

Kiro's API differs from the Anthropic Messages API in ways that are easy to break. Each point
below has a check in `tests/checks/`; run `npm test` after any change here.

- **Two client formats, one set of Kiro rules.** OpenAI-format clients go through
  `openai-to-kiro.ts` and get OpenAI chunks (`executors/kiro/openaiAnswer.ts`). Claude Messages
  clients go straight through `claude-to-kiro.ts` and get Anthropic events
  (`translator/response/kiro-to-claude.ts`); `TROUTEAI_KIRO_CLAUDE_DIRECT=0` sends them through
  the OpenAI format again. The request rules live once in `openai-to-kiro/kiroTurns.ts` and
  `kiroPayload.ts`, the answer rules once in `executors/kiro/answer.ts`: change a rule there,
  never in one front end. The OpenAI path must give the same bytes as before
  (`check-kiro-openai-golden.mts`); the Claude path may differ from the old one only as
  `check-kiro-claude-request.mts` and `check-kiro-claude-answer.mts` list.

- **Client identity.** Every Kiro call takes its headers from `open-sse/config/kiroIdentity.ts`.
  Kiro refuses old client versions with 403, so the version lives in that one file.
- **Profile.** Calls send the account's own profile, looked up by `findKiroProfileArn()` and
  kept in memory only. Never store it on the connection: an organisation profile is shared, and
  the import routes match accounts by it.
- **Effort and thinking.** Model-name suffixes (`-low` … `-max`) and the client's settings are
  mapped by the table in `translator/request/openai-to-kiro/adaptiveThinking.ts`, which mirrors
  Kiro's own model schema. A wrong entry gets a 400 from Kiro.
- **Thinking cannot be switched off on Kiro.** A client's "thinking off" becomes low effort with
  the thinking display omitted.
- **Refusals.** Kiro answers a refusal with HTTP 200, no content and a `CONTENT_FILTERED` stop
  reason. `readKiroStopMetadata` / `kiroFinishReason` turn it into a refusal for the client, and
  `KIRO_REFUSAL_FALLBACK` asks a lower model once when nothing was sent yet. Never a 502, never
  an account cooldown.
- **Thinking signatures.** Pass a signature on only after reasoning text. Signed thinking goes
  back to Kiro only; other OpenAI-format upstreams never see `reasoning_signature`.
- **Prompt caching.** Kiro caches prompt prefixes at message boundaries. Anything that changes
  an earlier history turn breaks it. The system prompt is its own first turn (`splitSystemTurn`).
  A change to the request shape must be checked against what reads it: `kiroHelperPromptKey`,
  the conversation id seed, and tool promotion.
- **`max_tokens` and stop sequences.** Kiro applies neither. The request builder stashes the
  client's values as `_clientLimits` (never sent upstream) and the executor applies them to the
  visible text only. Thinking and tool calls are never cut.
- **Finished or not.** `kiroAnswerClosed` decides whether an answer finished. A failure before
  content becomes an HTTP error so retries and other accounts run; after content it becomes an
  in-stream error. Never a normal "stop".
- **Structured output and tool choice.** Kiro has no format field and no tool-choice field;
  `kiroJsonInstruction` and `kiroToolChoiceInstruction` turn them into instruction lines after
  the message.
- **The current message.** The thinking line and the time line go on the current message only,
  never into history. A turn of tool results only gets no time line: its content is the thinking
  line alone, or empty. Earlier turns must stay byte-equal from request to request, or Kiro's
  prompt cache is lost (`check-kiro-prefix.mts`).

Tests never call `/api/oauth/kiro/auto-import` and never use a real account. The fake Kiro
server is `tests/smoke/mock-kiro.mjs`.
