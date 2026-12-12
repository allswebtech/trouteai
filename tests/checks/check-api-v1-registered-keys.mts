// The registered keys under /v1 (issue, list, get, revoke, the issuance limits per provider and
// per account, the quota pre-check) and the optional issue report: management callers only, every
// input validated, the raw key shown once, the limits enforced; the report never calls out with a
// repository name that is not owner/repo. In-process, a throwaway database, no network.
//   sh tests/checks/run.sh check-api-v1-registered-keys.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
// A password is set: requests must authenticate (a first run lets the machine itself in).
process.env.INITIAL_PASSWORD = "fake-initial-password-0000";
delete process.env.GITHUB_ISSUES_REPO;
delete process.env.GITHUB_ISSUES_TOKEN;

const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const keysRoute = await import("../../src/app/api/v1/registered-keys/route.ts");
const keyRoute = await import("../../src/app/api/v1/registered-keys/[id]/route.ts");
const revokeRoute = await import("../../src/app/api/v1/registered-keys/[id]/revoke/route.ts");
const providerLimits = await import("../../src/app/api/v1/providers/[provider]/limits/route.ts");
const accountLimits = await import("../../src/app/api/v1/accounts/[id]/limits/route.ts");
const quotaCheck = await import("../../src/app/api/v1/quotas/check/route.ts");
const issueReport = await import("../../src/app/api/v1/issues/report/route.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

let outbound = 0;
globalThis.fetch = (async () => {
  outbound++;
  throw new Error("no network in this check");
}) as typeof fetch;

const manage = (
  (await createApiKey("operator", "fake-machine-0001", ["manage"])) as { key: string }
).key;
const plain = ((await createApiKey("client", "fake-machine-0002")) as { key: string }).key;

const req = (path: string, key: string | null, init: { method?: string; body?: unknown } = {}) =>
  new Request(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(init.body === undefined
      ? {}
      : { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) }),
  });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
const json = async (res: Response) => {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

// ── who may call ──────────────────────────────────────────────────────────────────────────────
for (const [who, key] of [
  ["no credential", null],
  ["an inference key without manage scope", plain],
] as const) {
  const statuses = [
    (await keysRoute.GET(req("/v1/registered-keys", key))).status,
    (await keysRoute.POST(req("/v1/registered-keys", key, { method: "POST", body: { name: "x" } })))
      .status,
    (await keyRoute.GET(req("/v1/registered-keys/k", key), params({ id: "k" }))).status,
    (
      await keyRoute.DELETE(
        req("/v1/registered-keys/k", key, { method: "DELETE" }),
        params({ id: "k" })
      )
    ).status,
    (
      await revokeRoute.POST(
        req("/v1/registered-keys/k/revoke", key, { method: "POST" }),
        params({ id: "k" })
      )
    ).status,
    (
      await providerLimits.GET(
        req("/v1/providers/openai/limits", key),
        params({ provider: "openai" })
      )
    ).status,
    (
      await accountLimits.PUT(
        req("/v1/accounts/a/limits", key, { method: "PUT", body: { maxActiveKeys: 1 } }),
        params({ id: "a" })
      )
    ).status,
    (await quotaCheck.GET(req("/v1/quotas/check?provider=openai", key))).status,
    (
      await issueReport.POST(
        req("/v1/issues/report", key, { method: "POST", body: { title: "t" } })
      )
    ).status,
  ];
  check(
    `${who}: every registered-key, limit, quota and report route refuses (401 or 403)`,
    statuses.every((s) => s === 401 || s === 403),
    statuses.join(",")
  );
}

// ── issue, list, get, revoke ───────────────────────────────────────────────────────────────────
const issued = await keysRoute.POST(
  req("/v1/registered-keys", manage, {
    method: "POST",
    body: { name: "ci runner", provider: "openai", accountId: "acct-1", idempotencyKey: "idem-1" },
  })
);
const issuedBody = await json(issued);
check(
  "a management key issues a key: 201 with the raw key once and its id and prefix",
  issued.status === 201 &&
    typeof issuedBody.key === "string" &&
    issuedBody.key.length > 16 &&
    typeof issuedBody.keyId === "string" &&
    typeof issuedBody.keyPrefix === "string" &&
    issuedBody.key.startsWith(issuedBody.keyPrefix),
  `${issued.status} ${JSON.stringify({ ...issuedBody, key: issuedBody.key ? "(set)" : undefined })}`
);
const rawKey: string = issuedBody.key ?? "";
const keyId: string = issuedBody.keyId ?? "";

const again = await keysRoute.POST(
  req("/v1/registered-keys", manage, {
    method: "POST",
    body: { name: "ci runner", provider: "openai", accountId: "acct-1", idempotencyKey: "idem-1" },
  })
);
check("the same idempotency key is refused (409)", again.status === 409, String(again.status));

const listed = await json(await keysRoute.GET(req("/v1/registered-keys?provider=openai", manage)));
check(
  "the list shows the key, never its raw value",
  listed.total === 1 && listed.keys?.[0]?.id === keyId && !JSON.stringify(listed).includes(rawKey),
  JSON.stringify(listed).slice(0, 200)
);
const one = await keyRoute.GET(req(`/v1/registered-keys/${keyId}`, manage), params({ id: keyId }));
const oneBody = await json(one);
check(
  "one key by id, without its raw value",
  one.status === 200 && oneBody.key?.id === keyId && !JSON.stringify(oneBody).includes(rawKey),
  String(one.status)
);
const missing = await keyRoute.GET(req("/v1/registered-keys/nope", manage), params({ id: "nope" }));
check("an unknown id is 404", missing.status === 404, String(missing.status));

for (const [what, url] of [
  ["a provider longer than 80 characters", `/v1/registered-keys?provider=${"p".repeat(81)}`],
] as const) {
  const res = await keysRoute.GET(req(url, manage));
  check(`list with ${what}: 400`, res.status === 400, String(res.status));
}
for (const [what, body] of [
  ["no name", { provider: "openai" }],
  ["a name of 121 characters", { name: "n".repeat(121) }],
  ["a negative daily budget", { name: "x", dailyBudget: -1 }],
  ["an expiry that is not a date", { name: "x", expiresAt: "tomorrow" }],
  ["a body that is not JSON", "{not json"],
] as const) {
  const res = await keysRoute.POST(req("/v1/registered-keys", manage, { method: "POST", body }));
  check(`issue with ${what}: 400`, res.status === 400, String(res.status));
}

const revoked = await revokeRoute.POST(
  req(`/v1/registered-keys/${keyId}/revoke`, manage, { method: "POST" }),
  params({ id: keyId })
);
check("revoke by POST: 200", revoked.status === 200, String(revoked.status));
const twice = await keyRoute.DELETE(
  req(`/v1/registered-keys/${keyId}`, manage, { method: "DELETE" }),
  params({ id: keyId })
);
check("a key revoked already: 404", twice.status === 404, String(twice.status));

// ── issuance limits and the quota pre-check ─────────────────────────────────────────────────────
const setLimit = await providerLimits.PUT(
  req("/v1/providers/anthropic/limits", manage, { method: "PUT", body: { maxActiveKeys: 1 } }),
  params({ provider: "anthropic" })
);
const setLimitBody = await json(setLimit);
check(
  "a provider's limit is set and read back",
  setLimit.status === 200 && setLimitBody.limits?.maxActiveKeys === 1,
  `${setLimit.status} ${JSON.stringify(setLimitBody)}`
);
const badLimit = await providerLimits.PUT(
  req("/v1/providers/anthropic/limits", manage, { method: "PUT", body: { maxActiveKeys: 0 } }),
  params({ provider: "anthropic" })
);
check("a limit of 0 is refused (400)", badLimit.status === 400, String(badLimit.status));

const before = await json(await quotaCheck.GET(req("/v1/quotas/check?provider=anthropic", manage)));
check(
  "before the first key the pre-check allows one",
  before.allowed === true,
  JSON.stringify(before)
);
const first = await keysRoute.POST(
  req("/v1/registered-keys", manage, {
    method: "POST",
    body: { name: "a1", provider: "anthropic" },
  })
);
check("the first key under the limit is issued", first.status === 201, String(first.status));
const after = await json(await quotaCheck.GET(req("/v1/quotas/check?provider=anthropic", manage)));
check(
  "at the limit the pre-check says no, with the reason",
  after.allowed === false && after.errorCode === "MAX_ACTIVE_KEYS_EXCEEDED",
  JSON.stringify(after)
);
const second = await keysRoute.POST(
  req("/v1/registered-keys", manage, {
    method: "POST",
    body: { name: "a2", provider: "anthropic" },
  })
);
check("a key over the limit is refused (429)", second.status === 429, String(second.status));
const longQuery = await quotaCheck.GET(
  req(`/v1/quotas/check?accountId=${"a".repeat(121)}`, manage)
);
check(
  "the pre-check with an account id over 120 characters: 400",
  longQuery.status === 400,
  String(longQuery.status)
);

const acct = await accountLimits.PUT(
  req("/v1/accounts/acct-9/limits", manage, { method: "PUT", body: { dailyIssueLimit: 3 } }),
  params({ id: "acct-9" })
);
const acctBody = await json(acct);
check(
  "an account's limit is set and read back",
  acct.status === 200 && acctBody.limits?.dailyIssueLimit === 3,
  `${acct.status} ${JSON.stringify(acctBody)}`
);

// ── the optional issue report ─────────────────────────────────────────────────────────────────
const unset = await issueReport.POST(
  req("/v1/issues/report", manage, {
    method: "POST",
    body: { title: "quota hit", provider: "openai" },
  })
);
const unsetBody = await json(unset);
check(
  "report without a repository set: 202, logged only, nothing sent",
  unset.status === 202 && unsetBody.githubIssueCreated === false && outbound === 0,
  `${unset.status} ${JSON.stringify(unsetBody)} outbound=${outbound}`
);
process.env.GITHUB_ISSUES_TOKEN = "fake-token-0000";
for (const repo of ["owner/..", "owner/repo/../../user", "owner", "own er/repo"]) {
  process.env.GITHUB_ISSUES_REPO = repo;
  const res = await issueReport.POST(
    req("/v1/issues/report", manage, { method: "POST", body: { title: "quota hit" } })
  );
  const body = await json(res);
  check(
    `report with the repository '${repo}': refused before any call (202, not owner/repo)`,
    res.status === 202 && body.githubIssueCreated === false && outbound === 0,
    `${res.status} ${JSON.stringify(body)} outbound=${outbound}`
  );
}
for (const [what, body] of [
  ["no title", { provider: "openai" }],
  ["a title of 301 characters", { title: "t".repeat(301) }],
  ["a label of 51 characters", { title: "t", labels: ["l".repeat(51)] }],
] as const) {
  const res = await issueReport.POST(req("/v1/issues/report", manage, { method: "POST", body }));
  check(`report with ${what}: 400`, res.status === 400, String(res.status));
}

process.exit(failed ? 1 : 0);
