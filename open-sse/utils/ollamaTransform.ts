type PendingToolCall = {
  id?: string;
  function: {
    name: string;
    arguments: string;
  };
};

function ollamaArguments(value: unknown): unknown {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(typeof value === "string" && value ? value : "{}");
  } catch {
    return {};
  }
}

/** One OpenAI chat completion (the answer to `stream: false`) as one Ollama chat object. */
function ollamaCompletion(text: string, model): string {
  const message: Record<string, unknown> = { role: "assistant", content: "" };
  try {
    const choice = JSON.parse(text)?.choices?.[0]?.message;
    if (typeof choice?.content === "string") message.content = choice.content;
    if (Array.isArray(choice?.tool_calls) && choice.tool_calls.length > 0) {
      message.tool_calls = choice.tool_calls.map((tc) => ({
        function: {
          name: tc?.function?.name || "",
          arguments: ollamaArguments(tc?.function?.arguments),
        },
      }));
    }
  } catch {
    // Not a completion: an empty answer, as a stream without content gives.
  }
  return JSON.stringify({ model, message, done: true });
}

// Transform OpenAI SSE stream to Ollama JSON lines format
export function transformToOllama(response, model) {
  // An error keeps its own status, headers and body: an Ollama client reads the status.
  if (!response.ok) return response;

  // The answer to `stream: false` is one JSON completion, so the Ollama answer is one object.
  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
  if (contentType.includes("application/json") && response.body) {
    let text = "";
    const jsonDecoder = new TextDecoder();
    const toObject = new TransformStream({
      transform(chunk) {
        text += jsonDecoder.decode(chunk, { stream: true });
      },
      flush(controller) {
        text += jsonDecoder.decode();
        controller.enqueue(new TextEncoder().encode(ollamaCompletion(text, model)));
      },
    });
    return new Response(response.body.pipeThrough(toObject), {
      headers: { "Content-Type": "application/json" },
    });
  }

  let buffer = "";
  // Set once the stream carried an error: Ollama ends with the error line, no done line after it.
  let failed = false;
  let pendingToolCalls: Record<number, PendingToolCall> = {};
  const completedToolCalls: PendingToolCall[] = [];
  // One decoder for the whole stream: a character whose bytes arrive in two chunks stays whole.
  const decoder = new TextDecoder();

  const transform = new TransformStream(
    {
      transform(chunk, controller) {
        if (failed) return;
        const text = decoder.decode(chunk, { stream: true });
        buffer += text;
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();

          if (data === "[DONE]") {
            const ollamaEnd =
              JSON.stringify({ model, message: { role: "assistant", content: "" }, done: true }) +
              "\n";
            controller.enqueue(new TextEncoder().encode(ollamaEnd));
            return;
          }

          try {
            const parsed = JSON.parse(data);
            // A failure after the stream started (an `error` chunk): Ollama's error line.
            if (parsed?.error) {
              const message =
                typeof parsed.error === "string"
                  ? parsed.error
                  : String(parsed.error.message || "Upstream stream failed before completion.");
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify({ error: message }) + "\n")
              );
              failed = true;
              return;
            }
            const delta = parsed.choices?.[0]?.delta || {};
            const content = delta.content || "";
            const toolCalls = delta.tool_calls;

            if (toolCalls) {
              for (const tc of toolCalls) {
                const idx = tc.index;

                const toolCallId = tc.id != null ? String(tc.id) : tc.id;

                // Prevent merging tool_calls on same index if ID changes
                if (
                  pendingToolCalls[idx] &&
                  toolCallId &&
                  pendingToolCalls[idx].id !== toolCallId
                ) {
                  completedToolCalls.push(pendingToolCalls[idx]);
                  delete pendingToolCalls[idx];
                }

                if (!pendingToolCalls[idx]) {
                  pendingToolCalls[idx] = {
                    id: toolCallId,
                    function: { name: "", arguments: "" },
                  };
                }
                if (tc.function?.name) pendingToolCalls[idx].function.name += tc.function.name;
                if (tc.function?.arguments)
                  pendingToolCalls[idx].function.arguments += tc.function.arguments;
              }
            }

            if (content) {
              const ollama =
                JSON.stringify({ model, message: { role: "assistant", content }, done: false }) +
                "\n";
              controller.enqueue(new TextEncoder().encode(ollama));
            }

            const finishReason = parsed.choices?.[0]?.finish_reason;
            if (finishReason === "tool_calls" || finishReason === "stop") {
              const toolCallsArr = [...completedToolCalls, ...Object.values(pendingToolCalls)];
              if (toolCallsArr.length > 0) {
                const formattedCalls = toolCallsArr.map((tc) => ({
                  function: {
                    name: tc.function.name,
                    arguments: JSON.parse(tc.function.arguments || "{}"),
                  },
                }));
                const ollama =
                  JSON.stringify({
                    model,
                    message: { role: "assistant", content: "", tool_calls: formattedCalls },
                    done: true,
                  }) + "\n";
                controller.enqueue(new TextEncoder().encode(ollama));
                pendingToolCalls = {};
              } else if (finishReason === "stop") {
                const ollamaEnd =
                  JSON.stringify({
                    model,
                    message: { role: "assistant", content: "" },
                    done: true,
                  }) + "\n";
                controller.enqueue(new TextEncoder().encode(ollamaEnd));
              }
            }
          } catch (e) {
            // Silently ignore parse errors
          }
        }
      },
      flush(controller) {
        if (failed) return;
        const ollamaEnd =
          JSON.stringify({ model, message: { role: "assistant", content: "" }, done: true }) + "\n";
        controller.enqueue(new TextEncoder().encode(ollamaEnd));
      },
    },
    { highWaterMark: 16384 },
    { highWaterMark: 16384 }
  );

  return new Response(response.body.pipeThrough(transform), {
    headers: {
      "Content-Type": "application/x-ndjson",
    },
  });
}
