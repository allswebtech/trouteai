/**
 * The only place where the self-service page sends the API key over the network: in the
 * Authorization header of the self-service routes (the GET of /api/v1/me/*). Outcomes are a
 * closed set, so no server message, error object or key can reach the screen or a log from here.
 */
export type SelfServiceFailure =
  "invalid-key" | "missing-scope" | "network" | "server" | "invalid-response";
export type SelfServiceResult<T> =
  { ok: true; data: T } | { ok: false; failure: SelfServiceFailure | "aborted" };
export interface ResponseSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

export const quotaPath = (provider: string): string =>
  "/api/v1/me/quota/" + encodeURIComponent(provider);
export const usagePath = (range: string): string =>
  "/api/v1/me/usage?range=" + encodeURIComponent(range);

function failed<T>(failure: SelfServiceFailure | "aborted"): SelfServiceResult<T> {
  return { ok: false, failure };
}

/** Status only: the error body is never read. */
function refusal(status: number): SelfServiceFailure | null {
  if (status === 401) return "invalid-key";
  if (status === 403) return "missing-scope";
  if (status < 200 || status > 299) return "server";
  return null;
}

type Sent = Response | "network" | "aborted";
type Read<T> = { ok: true; data: T } | { ok: false; failure: "aborted" | "invalid-response" };

/** The one fetch of this module. */
async function dispatch(input: {
  path: string;
  apiKey: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<Sent> {
  const { path, apiKey, signal } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Authorization: "Bearer " + apiKey,
    Accept: "application/json",
  };
  try {
    return await fetchImpl(path, {
      method: "GET",
      headers,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
  } catch {
    return signal.aborted ? "aborted" : "network";
  }
}

/** Reads a 2xx answer through the schema. */
async function readAnswer<T>(
  response: Response,
  schema: ResponseSchema<T>,
  signal: AbortSignal
): Promise<Read<T>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, failure: signal.aborted ? "aborted" : "invalid-response" };
  }
  const parsed = schema.safeParse(body);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : { ok: false, failure: "invalid-response" };
}

export async function requestSelfService<T>(input: {
  path: string;
  apiKey: string;
  schema: ResponseSchema<T>;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SelfServiceResult<T>> {
  const response = await dispatch(input);
  if (typeof response === "string") return failed(response);
  const refused = refusal(response.status);
  if (refused) return failed(refused);
  const read = await readAnswer(response, input.schema, input.signal);
  return "failure" in read ? failed(read.failure) : read;
}
