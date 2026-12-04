/**
 * A Kiro answer as OpenAI `chat.completion.chunk` SSE: the format of OpenAI clients, and of
 * Claude clients when TROUTEAI_KIRO_CLAUDE_DIRECT=0 (their answer then goes on through
 * kiro-to-openai and openai-to-claude). Kiro's rules are in answer.ts; this only writes chunks.
 */
import { TEXT_ENCODER } from "./eventstream.ts";
import {
  kiroAnswerFinishReason,
  kiroFinishReason,
  type KiroAnswerSink,
  type KiroAnswerWriter,
  type KiroStreamError,
  type KiroStreamState,
} from "./answer.ts";

type JsonRecord = Record<string, unknown>;

/** An in-stream error chunk (`data: {"error": ...}`), read by kiro-to-openai.ts. */
export function kiroErrorChunk(error: KiroStreamError): Uint8Array {
  return TEXT_ENCODER.encode(`data: ${JSON.stringify({ error })}\n\n`);
}

function buildKiroFinishChunk(
  state: KiroStreamState,
  responseId: string,
  created: number,
  model: string,
  includeUsage: boolean
): JsonRecord {
  const finishChunk: JsonRecord = {
    id: responseId,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: kiroAnswerFinishReason(state),
        // Read by the OpenAI -> Claude step (stop_reason "stop_sequence"); ignored elsewhere.
        ...(state.stopSequence !== undefined && !state.hasToolCalls
          ? { stop_sequence: state.stopSequence }
          : {}),
        // Read by the OpenAI -> Claude step (Anthropic's `stop_details` of a refusal).
        ...(state.refusalDetails &&
        !state.hasToolCalls &&
        kiroFinishReason(state.stopReason) === "content_filter"
          ? { stop_details: state.refusalDetails }
          : {}),
      },
    ],
  };

  if (includeUsage && state.usage) {
    finishChunk.usage = state.usage;
  }

  return finishChunk;
}

export function createOpenAIAnswerWriter(
  sink: KiroAnswerSink,
  state: KiroStreamState,
  model: string,
  options: { clientFormat?: string } = {}
): KiroAnswerWriter {
  const claudeClient = options.clientFormat === "claude";
  // Reasoning of an attempt that was refused or failed was sent, and the answer of the next
  // attempt follows in the same stream (KiroAnswerWriter.dropAttempt).
  let reasoningSent = false;
  let reasoningDropped = false;
  let chunkIndex = 0;
  const responseId = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const send = (chunk: JsonRecord) =>
    sink.enqueue(TEXT_ENCODER.encode(`data: ${JSON.stringify(chunk)}\n\n`));
  const chunkOf = (delta: JsonRecord): JsonRecord => ({
    id: responseId,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  });
  const toolArgsChunk = (index: number, args: string) =>
    chunkOf({ tool_calls: [{ index, function: { arguments: args } }] });

  return {
    start() {
      chunkIndex++;
      send(chunkOf({ role: "assistant" }));
    },
    reasoning(text, tail) {
      const delta: JsonRecord =
        !tail && (state.reasoningChunkCount ?? 0) === 0 && chunkIndex === 0
          ? { role: "assistant", reasoning_content: text }
          : { reasoning_content: text };
      chunkIndex++;
      reasoningSent = true;
      send(chunkOf(delta));
    },
    signature(signature) {
      // An OpenAI client keeps one reasoning text: after a dropped attempt it holds that
      // attempt's thinking too, which this signature does not sign (Kiro would refuse the pair
      // with 400 THINKING_SIGNATURE_INVALID on the next turn), so it is left out.
      if (reasoningDropped && !claudeClient) return;
      chunkIndex++;
      send(chunkOf({ reasoning_signature: signature }));
    },
    redacted(data) {
      chunkIndex++;
      send(chunkOf({ reasoning_redacted: data }));
    },
    text(text) {
      const delta = chunkIndex === 0 ? { role: "assistant", content: text } : { content: text };
      chunkIndex++;
      send(chunkOf(delta));
    },
    toolStart(index, id, name) {
      const delta = {
        ...(chunkIndex === 0 ? { role: "assistant" } : {}),
        tool_calls: [
          {
            index,
            id,
            type: "function",
            function: {
              name,
              arguments: "",
            },
          },
        ],
      };
      chunkIndex++;
      send(chunkOf(delta));
    },
    toolArgs(index, _id, fragment) {
      chunkIndex++;
      send(toolArgsChunk(index, fragment));
    },
    // Object-form input goes out once, whole, when Kiro's message stops (toolFlush).
    toolSnapshot() {},
    toolStop() {},
    toolFlush(index, _id, json) {
      send(toolArgsChunk(index, json));
    },
    toolEmpty(index) {
      send(toolArgsChunk(index, "{}"));
    },
    finish() {
      send(buildKiroFinishChunk(state, responseId, created, model, true));
      sink.enqueue(TEXT_ENCODER.encode("data: [DONE]\n\n"));
    },
    error(error) {
      sink.enqueue(kiroErrorChunk(error));
    },
    dropAttempt() {
      if (!reasoningSent) return;
      reasoningDropped = true;
      reasoningSent = false;
      // A Claude client's answer goes on through openai-to-claude: this ends the open thinking
      // block there without a signature, so the next attempt's thinking gets a block of its own.
      if (!claudeClient) return;
      chunkIndex++;
      send(chunkOf({ reasoning_block_end: true }));
    },
  };
}
