// The SAP base address helper accepts a pasted full chat address and cuts the endpoint part off
// it. SAP documents its deployment chat address with an api-version query, so a pasted address
// can carry one. The endpoint part must be cut off when a query or a fragment follows it;
// otherwise the deployment is not recognised (key validation refuses the chat probe) and the
// models address is built on top of the chat address. Addresses without a query keep their
// answers. No network.
import {
  SAP_DEFAULT_BASE_URL,
  buildSapChatUrl,
  buildSapModelsUrl,
  isSapDeploymentUrl,
  normalizeSapBaseUrl,
} from "../../open-sse/config/sap.ts";

function check(ok: boolean, label: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}
function same(got: unknown, want: unknown, label: string) {
  check(got === want, `${label}${got === want ? "" : ` (got ${String(got)}, want ${String(want)})`}`);
}

const SAP_HOST = "https://aicore.example.test";
const DEPLOYMENT = `${SAP_HOST}/v2/lm/deployments/d123`;
const SAP_MODELS = `${SAP_HOST}/v2/lm/scenarios/foundation-models/models`;

for (const pasted of [
  `${DEPLOYMENT}/chat/completions?api-version=2024-02-01`,
  `${DEPLOYMENT}/chat/completions#top`,
]) {
  same(normalizeSapBaseUrl(pasted), DEPLOYMENT, `SAP base of ${pasted}`);
  check(isSapDeploymentUrl(pasted), `SAP deployment seen in ${pasted}`);
  same(buildSapModelsUrl(pasted), SAP_MODELS, `SAP models address of ${pasted}`);
  same(buildSapChatUrl(pasted), `${DEPLOYMENT}/chat/completions`, `SAP chat address of ${pasted}`);
}

// Answers that must not change.
same(normalizeSapBaseUrl(null), SAP_DEFAULT_BASE_URL, "SAP default base");
same(normalizeSapBaseUrl(`${DEPLOYMENT}/`), DEPLOYMENT, "SAP deployment with a slash");
same(normalizeSapBaseUrl(`${DEPLOYMENT}?x=1`), DEPLOYMENT, "SAP deployment with a query");
same(normalizeSapBaseUrl(`${DEPLOYMENT}/chat/completions`), DEPLOYMENT, "SAP chat address");
same(normalizeSapBaseUrl(`${DEPLOYMENT}/Chat/Completions`), DEPLOYMENT, "SAP chat address, capitals");
check(isSapDeploymentUrl(DEPLOYMENT), "SAP deployment seen");
check(!isSapDeploymentUrl(SAP_HOST), "SAP bare host is no deployment");
same(buildSapModelsUrl(DEPLOYMENT), SAP_MODELS, "SAP models address");
same(buildSapModelsUrl(SAP_HOST), SAP_MODELS, "SAP models address from the bare host");
same(buildSapChatUrl(DEPLOYMENT), `${DEPLOYMENT}/chat/completions`, "SAP chat address");
same(normalizeSapBaseUrl("not a url/chat/completions"), "not a url", "SAP text that is no address");
