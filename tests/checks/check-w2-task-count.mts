// Task-aware combo routing (taskAwareRouting.ts) counts each turn of a request once, whatever
// its format: OpenAI `messages`, Responses `input`, Gemini `contents` (top level or under
// `request`). A short Gemini chat must not look like a long conversation. Fake bodies only; no
// network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-task-count.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { getTaskSignals, classifyTask } =
  await import("../../open-sse/services/taskAwareRouting.ts");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const turns = (n: number, make: (i: number) => Record<string, unknown>) =>
  Array.from({ length: n }, (_, i) => make(i));
const geminiTurn = (i: number) => ({
  role: i % 2 ? "model" : "user",
  parts: [{ text: `turn ${i}` }],
});

{
  const s = getTaskSignals({ contents: turns(9, geminiTurn) });
  check(
    "Gemini contents at the top level: 9 turns count 9",
    s.messageCount === 9,
    String(s.messageCount)
  );
}
{
  const s = getTaskSignals({ request: { contents: turns(9, geminiTurn) } });
  check(
    "Gemini contents under request: 9 turns count 9",
    s.messageCount === 9,
    String(s.messageCount)
  );
}
{
  const s = getTaskSignals({
    messages: turns(5, (i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` })),
  });
  check("OpenAI messages: 5 turns count 5", s.messageCount === 5, String(s.messageCount));
}
{
  const s = getTaskSignals({
    input: turns(4, (i) => ({ role: "user", content: `turn ${i}` })),
  });
  check("Responses input: 4 turns count 4", s.messageCount === 4, String(s.messageCount));
}
{
  const t = classifyTask({ contents: turns(9, geminiTurn) });
  check(
    "a 9-turn Gemini chat is not a long conversation",
    !t.reasons.includes("long-conversation"),
    t.reasons.join(",")
  );
}
{
  const t = classifyTask({ contents: turns(16, geminiTurn) });
  check(
    "a 16-turn Gemini chat is a long conversation",
    t.reasons.includes("long-conversation"),
    t.reasons.join(",")
  );
}
process.exit(failed > 0 ? 1 : 0);
