import { isDeepStrictEqual } from "node:util";

type SettingsRecord = Record<string, unknown>;

export interface OptInSchedulerControls {
  isBankedResetAutoApplyOn(raw: unknown): Promise<boolean>;
  startBankedResetAutoApply(): Promise<void>;
  stopBankedResetAutoApply(): Promise<void>;
  startCodexResetCreditAutospend(): Promise<void>;
}

const defaultControls: OptInSchedulerControls = {
  async isBankedResetAutoApplyOn(raw) {
    const { mergeBankedResetAutoApplySettings } = await import("@/lib/usage/bankedResetPolicy");
    return mergeBankedResetAutoApplySettings(raw).enabled;
  },
  async startBankedResetAutoApply() {
    (await import("@/lib/services/bankedResetAutoApply")).startBankedResetAutoApply();
  },
  async stopBankedResetAutoApply() {
    (await import("@/lib/services/bankedResetAutoApply")).stopBankedResetAutoApply();
  },
  async startCodexResetCreditAutospend() {
    (await import("@/lib/services/codexResetCreditAutospend")).startCodexResetCreditAutospend();
  },
};

/**
 * The boot starts the opt-in schedulers only when their setting is already on. A save that
 * switches one on or off takes effect at once here, without a restart. Best effort: a failure
 * is logged and never fails the save.
 */
export async function syncOptInSchedulers(
  before: SettingsRecord,
  after: SettingsRecord,
  controls: OptInSchedulerControls = defaultControls
): Promise<void> {
  try {
    if (!isDeepStrictEqual(before.bankedResetAutoApply, after.bankedResetAutoApply)) {
      if (await controls.isBankedResetAutoApplyOn(after.bankedResetAutoApply)) {
        await controls.startBankedResetAutoApply();
      } else {
        await controls.stopBankedResetAutoApply();
      }
    }
    const credits = after.codexSpendExpiringResetCredits as { enabled?: unknown } | undefined;
    const creditsBefore = before.codexSpendExpiringResetCredits as
      { enabled?: unknown } | undefined;
    // Switched off, the auto-spend tick finds the setting off and does nothing; it pauses
    // while the server is idle.
    if (credits?.enabled === true && creditsBefore?.enabled !== true) {
      await controls.startCodexResetCreditAutospend();
    }
  } catch (error) {
    console.warn(
      "[settings] opt-in scheduler switch failed:",
      error instanceof Error ? error.message : String(error)
    );
  }
}
