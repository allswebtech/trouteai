/**
 * The one line at the top of the Health page. The process being up is not enough to say
 * "all systems operational": with no account, or with accounts that have problems, it is not.
 */
export type HealthHeadline = {
  kind: "ok" | "none" | "unavailable" | "problems" | "process";
  count: number;
};

export function healthHeadline(input: {
  processStatus: string | null | undefined;
  readyReason: string | null | undefined;
  issueCount: number;
}): HealthHeadline {
  if (input.processStatus !== "healthy") return { kind: "process", count: input.issueCount };
  if (input.readyReason === "no-accounts") return { kind: "none", count: 0 };
  if (input.readyReason === "all-accounts-unavailable") return { kind: "unavailable", count: 0 };
  // Starting, stopping or a database that does not answer: the process is not ready either.
  if (input.readyReason && input.readyReason !== "ok")
    return { kind: "process", count: input.issueCount };
  if (input.issueCount > 0) return { kind: "problems", count: input.issueCount };
  return { kind: "ok", count: 0 };
}
