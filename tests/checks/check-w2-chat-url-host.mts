// The browser-backed web chat takes the page's answer from the request whose address matches the
// provider's chat address. The host test was a bare "ends with": for duck.ai it also took a host
// such as evilduck.ai, so an answer from another site with the same path could be read back as
// the provider's. The host must now be the domain itself or one of its subdomains. In-process.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-chat-url-host.mts
process.on("warning", () => {});

const { chatUrlMatcher } = await import("../../open-sse/services/browserBackedChat.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const chat = "https://duck.ai/duckchat/v1/chat";
check(
  "a look-alike host that only ends with the domain is refused",
  chatUrlMatcher("https://evilduck.ai/duckchat/v1/chat", "duck.ai", chat) === false
);
check(
  "the domain itself matches",
  chatUrlMatcher("https://duck.ai/duckchat/v1/chat?x=1", "duck.ai", chat) === true
);
check(
  "a subdomain of the domain matches, as before",
  chatUrlMatcher("https://api.duck.ai/duckchat/v1/chat", "duck.ai", chat) === true
);
check("the exact chat address matches, as before", chatUrlMatcher(chat, "duck.ai", chat) === true);
const claude =
  "https://claude.ai/api/organizations/org-1/chat_conversations/PLACEHOLDER/completion";
check(
  "a dynamic id segment still matches, as before",
  chatUrlMatcher(
    "https://claude.ai/api/organizations/org-1/chat_conversations/conv-9/completion",
    "claude.ai",
    claude
  ) === true
);
check(
  "another path on the domain is refused, as before",
  chatUrlMatcher("https://duck.ai/duckchat/v1/status", "duck.ai", chat) === false
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
