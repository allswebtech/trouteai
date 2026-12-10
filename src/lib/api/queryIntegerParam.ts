import { NextResponse } from "next/server";

type IntegerParam = { ok: true; value: number } | { ok: false; response: Response };

/**
 * Reads an integer query parameter (`?limit=`, `?offset=`, `?page=`). An absent or empty parameter
 * gives the fallback; anything that is not a plain decimal integer (`abc`, `1.5`, `1e3`, a number
 * too large to hold exactly) is refused with the 400 `response` the caller returns. Range limits
 * stay with the caller. Without this, `Number("abc")` gives NaN: `Math.max(1, NaN)` is NaN, and a
 * NaN bound to SQLite's `LIMIT ?` throws, so the route answered 500.
 */
export function parseIntegerQueryParam(
  searchParams: URLSearchParams,
  name: string,
  fallback: number
): IntegerParam {
  const raw = searchParams.get(name);
  if (raw === null || raw === "") return { ok: true, value: fallback };
  const value = /^-?\d{1,16}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: { message: `${name} must be an integer`, type: "invalid_request_error" } },
        { status: 400 }
      ),
    };
  }
  return { ok: true, value };
}
