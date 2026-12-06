// The video provider table is a plain object looked up by a provider name. getVideoProvider is
// exported from the open-sse package (open-sse/index.ts) and is called by the provider models
// listing (src/lib/providers/staticModels.ts). A name that is a built-in object property must
// count as unknown, not come back as Object's own function or prototype. Real names keep their
// answers. No network.
import { getVideoProvider, parseVideoModel } from "../../open-sse/config/videoRegistry.ts";

function check(ok: boolean, label: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}

const BUILT_IN_NAMES = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];

for (const name of BUILT_IN_NAMES) {
  const found = getVideoProvider(name);
  check(found === null, `getVideoProvider("${name}") is unknown (got ${typeof found})`);
  check(parseVideoModel(`${name}/x`).provider === null, `parseVideoModel("${name}/x") is unknown`);
}

// Real names keep their answers.
check(getVideoProvider("vertex")?.id === "vertex", "vertex is found");
check(getVideoProvider("adobe-firefly")?.id === "adobe-firefly", "adobe-firefly is found");
check(getVideoProvider("flow") === null, "an alias is not a provider id, as before");
check(getVideoProvider("no-such-video") === null, "an unknown real-looking name is unknown");
check(parseVideoModel("flow/veo-3").provider === "googleflow", "an alias prefix still parses");
