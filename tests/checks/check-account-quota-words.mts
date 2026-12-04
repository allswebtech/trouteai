// What the account page and the combo page say about quota: has quota or not, when a used-up
// quota comes back in plain words, and how many accounts of a combo can answer now (pinned
// steps and steps that stand for every account of a provider). Pure functions, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-account-quota-words.mts
import {
  backInWords,
  canAnswerNow,
  comboAccountsReady,
  isOutOfQuota,
  quotaBackAt,
} from "../../src/shared/utils/accountQuota.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const now = Date.UTC(2026, 11, 4, 12, 0, 0);
const monthTurn = new Date(Date.UTC(2027, 0, 1)).toISOString();
const used = { id: "a", provider: "kiro", isActive: true, testStatus: "unavailable", rateLimitedUntil: monthTurn, lastErrorType: "quota_exhausted" };
const fine = { id: "b", provider: "kiro", isActive: true, testStatus: "active", rateLimitedUntil: null };
const cooling = { id: "c", provider: "kiro", isActive: true, testStatus: "unavailable", rateLimitedUntil: new Date(now + 30_000).toISOString(), lastErrorType: "rate_limited" };
const off = { id: "d", provider: "kiro", isActive: false, testStatus: "active" };
const past = { ...used, id: "e", rateLimitedUntil: new Date(now - 1000).toISOString() };

check("a used-up account has no quota", isOutOfQuota(used, now) && !canAnswerNow(used, now));
check("it says when the quota comes back", quotaBackAt(used, now) === monthTurn, String(quotaBackAt(used, now)));
check("an account with quota has quota", !isOutOfQuota(fine, now) && canAnswerNow(fine, now));
check("a short cooldown is not a used-up quota", !isOutOfQuota(cooling, now) && !canAnswerNow(cooling, now));
check("past its reset the account has quota again", !isOutOfQuota(past, now) && canAnswerNow(past, now));
check("27.5 days ahead reads as 28 days", backInWords(monthTurn, now) === "in 28 days", String(backInWords(monthTurn, now)));
check("5 hours ahead reads as hours", backInWords(new Date(now + 5 * 3600_000).toISOString(), now) === "in 5 hours");
check("12 minutes ahead reads as minutes", backInWords(new Date(now + 12 * 60_000).toISOString(), now) === "in 12 minutes");
check("a time past says nothing", backInWords(new Date(now - 1).toISOString(), now) === null);

const accounts = [used, fine, cooling, off];
const pinned = comboAccountsReady(accounts.slice(0, 3).map((a) => ({ connectionId: a.id, model: "kiro/claude-sonnet-5" })), accounts, now);
check("pinned steps: 1 of 3 accounts can answer now", pinned.ready === 1 && pinned.total === 3, JSON.stringify(pinned));
const all = comboAccountsReady([{ providerId: "kiro", model: "kiro/claude-sonnet-5" }], accounts, now);
check("a step for every account counts the switched-on ones: 1 of 3", all.ready === 1 && all.total === 3, JSON.stringify(all));
const plain = comboAccountsReady(["kiro/claude-sonnet-5", { connectionId: "b" }], accounts, now);
check("a plain model step and a pinned step of the same account count it once", plain.total === 3, JSON.stringify(plain));

process.exit(failed ? 1 : 0);
