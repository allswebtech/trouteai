"use client";

import type { Dispatch, SetStateAction } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/shared/components";
import { Rows, GroupHead, FieldBlock, StatePill } from "@/shared/components/easy";

export type BackupCleanupOptions = {
  keepLatest: number;
  retentionDays: number;
};

export type BackupRetentionStatus = {
  type: string;
  message: string;
};

export type StorageBackupHealth = {
  backupCount?: number;
  backupRetention: {
    maxFiles: number;
    days: number;
  };
};

type DatabaseBackupRetentionCardProps = {
  title: string;
  className?: string;
  storageHealth: StorageBackupHealth;
  backupCleanupOptions: BackupCleanupOptions;
  setBackupCleanupOptions: Dispatch<SetStateAction<BackupCleanupOptions>>;
  saveBackupRetentionLoading: boolean;
  backupRetentionStatus: BackupRetentionStatus;
  setBackupRetentionStatus: Dispatch<SetStateAction<BackupRetentionStatus>>;
  cleanupBackupsLoading: boolean;
  cleanupBackupsStatus: BackupRetentionStatus;
  onSaveRetention: () => void;
  onCleanupBackups: () => void;
};

function StatusAlert({ status }: { status: BackupRetentionStatus }) {
  if (!status.message) return null;

  const isSuccess = status.type === "success";
  return (
    <div
      className={`mt-3 p-3 rounded-lg text-sm ${
        isSuccess
          ? "bg-success/10 text-success border border-success/20"
          : "bg-error/10 text-error border border-error/20"
      }`}
      role="alert"
    >
      <div className="flex items-center gap-2">
        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
          {isSuccess ? "check_circle" : "error"}
        </span>
        {status.message}
      </div>
    </div>
  );
}

export default function DatabaseBackupRetentionCard({
  title,
  className = "mb-4",
  storageHealth,
  backupCleanupOptions,
  setBackupCleanupOptions,
  saveBackupRetentionLoading,
  backupRetentionStatus,
  setBackupRetentionStatus,
  cleanupBackupsLoading,
  cleanupBackupsStatus,
  onSaveRetention,
  onCleanupBackups,
}: DatabaseBackupRetentionCardProps) {
  const t = useTranslations("settings");

  const number = (
    label: string,
    min: number,
    max: number,
    value: number,
    onChange: (n: number) => void
  ) => (
    <FieldBlock title={label}>
      <input
        type="number"
        aria-label={label}
        min={min}
        max={max}
        value={value}
        onChange={(e) => {
          setBackupRetentionStatus({ type: "", message: "" });
          onChange(Number.parseInt(e.target.value || String(min), 10));
        }}
        className="min-h-[var(--tap)] w-32 rounded-control border border-border-strong bg-surface px-3 text-[16px] text-text-main focus:border-primary focus:outline-none sm:text-sm"
      />
    </FieldBlock>
  );

  return (
    <section className={className === "mb-4" ? undefined : className}>
      <GroupHead title={title} />
      <Rows>
        <div data-easy="row" className="px-4 py-3">
          <p className="text-[12.5px] leading-snug text-text-muted">
            {t("storageBackupRetentionDescription")} <code>db_backups</code>.{" "}
            {t("storageBackupRetentionHelp")}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <StatePill kind="off">
              {t("storageBackupCount", { count: storageHealth.backupCount || 0 })}
            </StatePill>
            <StatePill kind="off">
              {t("storageBackupMaximum", { count: storageHealth.backupRetention.maxFiles })}
            </StatePill>
            <StatePill kind="off">
              {storageHealth.backupRetention.days > 0
                ? t("storageBackupAgeRetention", { count: storageHealth.backupRetention.days })
                : t("storageBackupAgeRetentionOff")}
            </StatePill>
          </div>
        </div>
        {number(t("storageBackupKeepLatest"), 1, 200, backupCleanupOptions.keepLatest, (parsed) =>
          setBackupCleanupOptions((prev) => ({
            ...prev,
            // The route refuses a value above the field's maximum, so both ends are clamped.
            keepLatest: Number.isFinite(parsed) ? Math.min(200, Math.max(1, parsed)) : 1,
          }))
        )}
        {number(
          t("storageBackupDeleteOlderThan"),
          0,
          3650,
          backupCleanupOptions.retentionDays,
          (parsed) =>
            setBackupCleanupOptions((prev) => ({
              ...prev,
              retentionDays: Number.isFinite(parsed) ? Math.min(3650, Math.max(0, parsed)) : 0,
            }))
        )}
        <div data-easy="row" className="flex flex-wrap gap-2 px-4 py-3">
          <Button
            variant="outline"
            icon="save"
            onClick={onSaveRetention}
            loading={saveBackupRetentionLoading}
          >
            {t("storageBackupSaveRetention")}
          </Button>
          <Button
            variant="outline"
            icon="auto_delete"
            onClick={onCleanupBackups}
            loading={cleanupBackupsLoading}
          >
            {t("storageBackupCleanOld")}
          </Button>
        </div>
      </Rows>
      <StatusAlert status={backupRetentionStatus} />
      <StatusAlert status={cleanupBackupsStatus} />
    </section>
  );
}
