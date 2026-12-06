// Loaded into every check by run.sh (tsx --import), after no-network.mjs: stand-ins for the calls
// the gateway makes to the internet by itself, so a check gets a fixed answer instead of a refusal.
// - the egress-IP lookup (src/lib/proxyEgress.ts) that a chat through a proxy warms in the background
import { _setEgressProbeForTests } from "../../src/lib/proxyEgress.ts";

_setEgressProbeForTests(async () => ({ ip: "192.0.2.1", latencyMs: 1 }));
