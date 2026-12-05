import { randomBytes } from "node:crypto";

/**
 * A response id for an answer whose upstream sent none. The clock alone repeats for two
 * answers in one millisecond, so a random part follows it. With four random bytes, one batch
 * of 10 000 ids made in one millisecond in about 90 held a repeat; twelve bytes (96 bits) do not.
 */
export function newResponseId(): string {
  return `resp_${Date.now()}_${randomBytes(12).toString("hex")}`;
}
