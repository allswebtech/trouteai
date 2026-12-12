type RequestTranslator = (
  model: string,
  body: Record<string, unknown>,
  stream?: boolean,
  credentials?: Record<string, unknown> | null
) => unknown;

type ResponseTranslator = (
  chunk: Record<string, unknown>,
  state: Record<string, unknown>
) => unknown;

const requestRegistry = new Map<string, RequestTranslator>();
const responseRegistry = new Map<string, ResponseTranslator>();

function makeKey(from: string, to: string) {
  return `${from}:${to}`;
}

export function register(
  from: string,
  to: string,
  requestFn?: RequestTranslator,
  responseFn?: ResponseTranslator
) {
  const key = makeKey(from, to);
  if (requestFn) {
    requestRegistry.set(key, requestFn);
  }
  if (responseFn) {
    responseRegistry.set(key, responseFn);
  }
}

// The formats come from requests: a pair with no registered translator gives undefined,
// never some other value to call.
export function getRequestTranslator(from: string, to: string) {
  const translator = requestRegistry.get(makeKey(from, to));
  return typeof translator === "function" ? translator : undefined;
}

export function getResponseTranslator(from: string, to: string) {
  const translator = responseRegistry.get(makeKey(from, to));
  return typeof translator === "function" ? translator : undefined;
}
