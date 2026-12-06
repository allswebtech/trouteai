// Task-aware routing (taskAwareRouter.ts) reads the text of a request to pick a task type. A
// content part whose `text` is not a string (a number, an object) is skipped instead of
// throwing, and the string parts beside it are still read. Fake bodies only; no network. Run
// from the repository root:
//   sh tests/checks/run.sh check-w2-task-text.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { detectTaskType, applyTaskAwareRouting, setTaskRoutingConfig } =
  await import("../../open-sse/services/taskAwareRouter.ts");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const detect = (body: unknown): string => {
  try {
    return detectTaskType(body);
  } catch (error) {
    return `threw: ${(error as Error).message}`;
  }
};
const user = (content: unknown) => ({ messages: [{ role: "user", content }] });

{
  const got = detect(user([{ type: "text", text: 42 }]));
  check("a text part that is a number gives chat", got === "chat", got);
}
{
  const got = detect(user([{ type: "text", text: { value: "debug this" } }]));
  check("a text part that is an object gives chat", got === "chat", got);
}
{
  const got = detect({
    messages: [
      { role: "system", content: [{ type: "text", text: 7 }] },
      { role: "user", content: "hello there" },
    ],
  });
  check("a system part that is a number gives chat", got === "chat", got);
}
{
  const got = detect(
    user([
      { type: "text", text: 5 },
      { type: "text", text: "Please debug this" },
    ])
  );
  check("a string part beside a number part is still read", got === "coding", got);
}
{
  setTaskRoutingConfig({ enabled: true });
  let got = "";
  try {
    const r = applyTaskAwareRouting("openai/gpt-test", user([{ type: "text", text: 42 }]));
    got = `${r.model} ${r.taskType} ${r.wasRouted}`;
  } catch (error) {
    got = `threw: ${(error as Error).message}`;
  }
  check(
    "routing turned on keeps the model for a number part",
    got === "openai/gpt-test chat false",
    got
  );
  setTaskRoutingConfig({ enabled: false });
}
{
  const got = detect(user("Please debug this function"));
  check("a string content is read as before", got === "coding", got);
}
{
  const got = detect(user([{ type: "text", text: "Summarize this thread" }]));
  check("a string text part is read as before", got === "summarization", got);
}
{
  const got = detect(user(["Write a poem about rain"]));
  check("a bare string part is read as before", got === "creative", got);
}
{
  const got = detect(user([{ type: "text", text: "" }, { type: "text" }, null]));
  check("empty, missing and null parts give chat as before", got === "chat", got);
}
process.exit(failed > 0 ? 1 : 0);
