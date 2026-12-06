"use client";

import { useState, useEffect, useRef } from "react";
import { Button, Badge, ConfirmModal, Input } from "@/shared/components";
import { importSuccessMessage, restoreSuccessMessage, storageNoticeType } from "./storageNotices";
import {
  SwitchRow,
  Rows,
  GroupHead,
  FieldBlock,
  Fold,
  StatePill,
  Stat,
  StatGrid,
} from "@/shared/components/easy";
import { extractApiErrorMessage } from "@/shared/http/apiErrorMessage";
import { useLocale, useTranslations } from "next-intl";
import DatabaseBackupRetentionCard from "./DatabaseBackupRetentionCard";

// Whitelist mirrored from src/lib/db/cleanup.ts::RESET_USAGE_HISTORY_PERIODS.
const RESET_USAGE_PERIOD_VALUES = [
  "5m",
  "1h",
  "3h",
  "6h",
  "12h",
  "1d",
  "7d",
  "30d",
  "all",
] as const;

const INPUT_CLASS =
  "min-h-[var(--tap)] w-full rounded-control border border-border-strong bg-surface px-3 text-[16px] text-text-main focus:border-primary focus:outline-none sm:text-sm";
const SELECT_CLASS = INPUT_CLASS;

/** One act of this page: the plain name and one plain line, the button at the end (below the
    text on a narrow phone). */
function DataActionRow({
  title,
  sub,
  label,
  busy,
  danger,
  onClick,
}: {
  title: string;
  sub?: string;
  label: string;
  busy?: boolean;
  danger?: boolean;
  onClick: () => void | Promise<void>;
}) {
  return (
    <div data-easy="row" className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <span className="min-w-0 flex-1 basis-44">
        <span className="block text-[13.5px] font-[550] text-text-main">{title}</span>
        {sub ? (
          <span className="mt-0.5 block text-[12.5px] leading-snug text-text-muted">{sub}</span>
        ) : null}
      </span>
      <Button variant={danger ? "danger" : "outline"} size="sm" loading={busy} onClick={onClick}>
        {label}
      </Button>
    </div>
  );
}

export default function SystemStorageTab() {
  const [backups, setBackups] = useState([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [backupsExpanded, setBackupsExpanded] = useState(false);
  const [restoreStatus, setRestoreStatus] = useState({ type: "", message: "" });
  const [restoringId, setRestoringId] = useState(null);
  const [confirmRestoreId, setConfirmRestoreId] = useState(null);
  const [manualBackupLoading, setManualBackupLoading] = useState(false);
  const [manualBackupStatus, setManualBackupStatus] = useState({ type: "", message: "" });
  const [exportLoading, setExportLoading] = useState(false);
  const [importLoading, setImportLoading] = useState(false);
  const [importStatus, setImportStatus] = useState({ type: "", message: "" });
  const [confirmImport, setConfirmImport] = useState(false);
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null);
  // Backup with its key: the passphrase it is sealed with, typed here and never stored.
  const [keyBackupOpen, setKeyBackupOpen] = useState(false);
  const [keyBackupPass, setKeyBackupPass] = useState("");
  const [importPass, setImportPass] = useState("");
  const [clearCacheLoading, setClearCacheLoading] = useState(false);
  const [clearCacheStatus, setClearCacheStatus] = useState({ type: "", message: "" });
  const [purgeLogsLoading, setPurgeLogsLoading] = useState(false);
  const [purgeLogsStatus, setPurgeLogsStatus] = useState({ type: "", message: "" });
  const [manualVacuumLoading, setManualVacuumLoading] = useState(false);
  const [manualVacuumStatus, setManualVacuumStatus] = useState({ type: "", message: "" });
  const [cleanupBackupsLoading, setCleanupBackupsLoading] = useState(false);
  const [cleanupBackupsStatus, setCleanupBackupsStatus] = useState({ type: "", message: "" });
  const [saveBackupRetentionLoading, setSaveBackupRetentionLoading] = useState(false);
  const [backupRetentionStatus, setBackupRetentionStatus] = useState({ type: "", message: "" });
  const [purgeQuotaSnapshotsLoading, setPurgeQuotaSnapshotsLoading] = useState(false);
  const [purgeQuotaSnapshotsStatus, setPurgeQuotaSnapshotsStatus] = useState({
    type: "",
    message: "",
  });
  const [purgeCallLogsLoading, setPurgeCallLogsLoading] = useState(false);
  const [purgeCallLogsStatus, setPurgeCallLogsStatus] = useState({ type: "", message: "" });
  const [purgeDetailedLogsLoading, setPurgeDetailedLogsLoading] = useState(false);
  const [purgeDetailedLogsStatus, setPurgeDetailedLogsStatus] = useState({ type: "", message: "" });
  const [resetUsageModalOpen, setResetUsageModalOpen] = useState(false);
  const [resetUsagePeriod, setResetUsagePeriod] = useState("all");
  const [resetUsageLoading, setResetUsageLoading] = useState(false);
  const [resetUsageStatus, setResetUsageStatus] = useState({ type: "", message: "" });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const locale = useLocale();
  const t = useTranslations("settings");
  const tc = useTranslations("common");
  const [storageHealth, setStorageHealth] = useState({
    driver: "sqlite",
    dbPath: "~/.trouteai/storage.sqlite",
    sizeBytes: 0,
    retentionDays: {
      app: 7,
      call: 7,
    },
    tableMaxRows: {
      callLogs: 100000,
      proxyLogs: 100000,
    },
    backupCount: 0,
    backupRetention: {
      maxFiles: 20,
      days: 0,
    },
    lastBackupAt: null,
  });
  const [backupCleanupOptions, setBackupCleanupOptions] = useState({
    keepLatest: 20,
    retentionDays: 0,
  });

  // Database settings state (tasks 23-26)
  const [dbSettings, setDbSettings] = useState<any>(null);
  // The last saved copy: what the Save buttons compare with and Cancel goes back to.
  const [dbSettingsBase, setDbSettingsBase] = useState<any>(null);
  const [dbSettingsLoading, setDbSettingsLoading] = useState(true);
  const [dbSettingsSaving, setDbSettingsSaving] = useState(false);
  const [dbStatsRefreshing, setDbStatsRefreshing] = useState(false);

  const loadBackups = async () => {
    setBackupsLoading(true);
    try {
      const res = await fetch("/api/db-backups");
      const data = await res.json();
      setBackups(data.backups || []);
    } catch (err) {
      console.error("Failed to fetch backups:", err);
    } finally {
      setBackupsLoading(false);
    }
  };

  const loadStorageHealth = async () => {
    try {
      const res = await fetch("/api/storage/health");
      if (!res.ok) return;
      const data = await res.json();
      setStorageHealth((prev) => ({ ...prev, ...data }));
      setBackupCleanupOptions({
        keepLatest: data.backupRetention?.maxFiles || 20,
        retentionDays: data.backupRetention?.days || 0,
      });
    } catch (err) {
      console.error("Failed to fetch storage health:", err);
    }
  };

  const loadDatabaseSettings = async () => {
    setDbSettingsLoading(true);
    try {
      const res = await fetch("/api/settings/database");
      if (res.ok) {
        const data = await res.json();
        setDbSettings(data);
        setDbSettingsBase(data);
      }
    } catch (err) {
      console.error("Failed to load database settings:", err);
    } finally {
      setDbSettingsLoading(false);
    }
  };

  const saveDatabaseSettings = async () => {
    if (!dbSettings) return;
    setDbSettingsSaving(true);
    try {
      const { logs, backup, cache, retention, aggregation, optimization } = dbSettings;
      const res = await fetch("/api/settings/database", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ logs, backup, cache, retention, aggregation, optimization }),
      });
      if (res.ok) {
        await loadDatabaseSettings();
      }
    } catch (err) {
      console.error("Failed to save database settings:", err);
    } finally {
      setDbSettingsSaving(false);
    }
  };

  const refreshDatabaseStats = async () => {
    setDbStatsRefreshing(true);
    try {
      await fetch("/api/settings/database/refresh-stats", { method: "POST" });
      await loadDatabaseSettings();
    } catch (err) {
      console.error("Failed to refresh database stats:", err);
    } finally {
      setDbStatsRefreshing(false);
    }
  };

  const handleSaveBackupRetention = async () => {
    setSaveBackupRetentionLoading(true);
    setBackupRetentionStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/db-backups", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(backupCleanupOptions),
      });
      const data = await res.json();
      if (res.ok) {
        setBackupRetentionStatus({
          type: "success",
          message: t("backupRetentionSaved"),
        });
        await loadStorageHealth();
      } else {
        setBackupRetentionStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("backupRetentionSaveFailed")),
        });
      }
    } catch {
      setBackupRetentionStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setSaveBackupRetentionLoading(false);
    }
  };

  const handleCleanupBackups = async () => {
    setCleanupBackupsLoading(true);
    setCleanupBackupsStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/db-backups", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(backupCleanupOptions),
      });
      const data = await res.json();
      if (res.ok) {
        setCleanupBackupsStatus({
          type: "success",
          message: t("backupCleanupSuccess", {
            backups: data.deletedBackupFamilies,
            files: data.deletedFiles,
          }),
        });
        await loadStorageHealth();
        if (backupsExpanded) await loadBackups();
      } else {
        setCleanupBackupsStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("backupCleanupFailed")),
        });
      }
    } catch {
      setCleanupBackupsStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setCleanupBackupsLoading(false);
    }
  };

  const handleClearCache = async () => {
    setClearCacheLoading(true);
    setClearCacheStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/cache", { method: "DELETE" });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        setClearCacheStatus({
          type: "success",
          message: t("cacheCleared") || "Cache cleared successfully",
        });
      } else {
        setClearCacheStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("clearCacheFailed") || "Failed to clear cache"),
        });
      }
    } catch {
      setClearCacheStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setClearCacheLoading(false);
    }
  };

  const handlePurgeExpiredLogs = async () => {
    setPurgeLogsLoading(true);
    setPurgeLogsStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/settings/purge-logs", { method: "POST" });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        const deleted = data?.deleted ?? 0;
        setPurgeLogsStatus({
          type: "success",
          message: t("logsDeleted", { count: deleted }),
        });
      } else {
        setPurgeLogsStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("purgeLogsFailed") || "Failed to purge logs"),
        });
      }
    } catch {
      setPurgeLogsStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setPurgeLogsLoading(false);
    }
  };

  const handlePurgeQuotaSnapshots = async () => {
    setPurgeQuotaSnapshotsLoading(true);
    setPurgeQuotaSnapshotsStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/settings/purge-quota-snapshots", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setPurgeQuotaSnapshotsStatus({
          type: "success",
          message: t("purgeQuotaSnapshotsSuccess", { count: data.deleted }),
        });
      } else {
        setPurgeQuotaSnapshotsStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("purgeQuotaSnapshotsFailed")),
        });
      }
    } catch {
      setPurgeQuotaSnapshotsStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setPurgeQuotaSnapshotsLoading(false);
    }
  };

  const handlePurgeCallLogs = async () => {
    setPurgeCallLogsLoading(true);
    setPurgeCallLogsStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/settings/purge-call-logs", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setPurgeCallLogsStatus({
          type: "success",
          message: t("purgeCallLogsSuccess", { count: data.deleted }),
        });
      } else {
        setPurgeCallLogsStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("purgeCallLogsFailed")),
        });
      }
    } catch {
      setPurgeCallLogsStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setPurgeCallLogsLoading(false);
    }
  };

  const handlePurgeDetailedLogs = async () => {
    setPurgeDetailedLogsLoading(true);
    setPurgeDetailedLogsStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/settings/purge-detailed-logs", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setPurgeDetailedLogsStatus({
          type: "success",
          message: t("purgeDetailedLogsSuccess", { count: data.deleted }),
        });
      } else {
        setPurgeDetailedLogsStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("purgeDetailedLogsFailed")),
        });
      }
    } catch {
      setPurgeDetailedLogsStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setPurgeDetailedLogsLoading(false);
    }
  };

  const handleResetUsageHistory = async () => {
    setResetUsageLoading(true);
    setResetUsageStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/settings/purge-usage-history", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ period: resetUsagePeriod }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        const deleted = data?.deleted ?? 0;
        setResetUsageStatus({
          type: "success",
          message:
            t("resetUsageSuccess", { count: deleted }) ||
            `Usage data reset (${deleted} row(s) deleted).`,
        });
        setResetUsageModalOpen(false);
      } else {
        setResetUsageStatus({
          type: "error",
          message:
            data?.error?.message ||
            (typeof data?.error === "string" ? data.error : null) ||
            t("resetUsageFailed") ||
            "Failed to reset usage data",
        });
      }
    } catch {
      setResetUsageStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setResetUsageLoading(false);
    }
  };

  const openResetUsageModal = () => {
    setResetUsagePeriod("all");
    setResetUsageStatus({ type: "", message: "" });
    setResetUsageModalOpen(true);
  };

  const handleManualVacuum = async () => {
    setManualVacuumLoading(true);
    setManualVacuumStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/settings/database/vacuum", { method: "POST" });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success !== false) {
        setManualVacuumStatus({
          type: "success",
          message: data?.message || t("vacuumCompleted"),
        });
        await loadDatabaseSettings();
        await loadStorageHealth();
      } else {
        setManualVacuumStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("vacuumFailed")),
        });
      }
    } catch {
      setManualVacuumStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setManualVacuumLoading(false);
    }
  };

  const handleManualBackup = async () => {
    setManualBackupLoading(true);
    setManualBackupStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/db-backups", { method: "PUT" });
      const data = await res.json();
      if (res.ok) {
        if (data.filename) {
          setManualBackupStatus({
            type: "success",
            message: t("backupCreated", { file: data.filename }),
          });
        } else {
          setManualBackupStatus({
            type: "info",
            message: data.message || t("noChangesSinceBackup"),
          });
        }
        await loadStorageHealth();
        if (backupsExpanded) await loadBackups();
      } else {
        setManualBackupStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("backupFailed")),
        });
      }
    } catch {
      setManualBackupStatus({ type: "error", message: t("errorOccurred") });
    } finally {
      setManualBackupLoading(false);
    }
  };

  const handleRestore = async (backupId) => {
    setRestoringId(backupId);
    setRestoreStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/db-backups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backupId }),
      });
      const data = await res.json();
      if (res.ok) {
        setRestoreStatus({
          type: storageNoticeType(data),
          message: restoreSuccessMessage(t, data),
        });
        await loadBackups();
        await loadStorageHealth();
      } else {
        setRestoreStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("restoreFailed")),
        });
      }
    } catch {
      setRestoreStatus({ type: "error", message: t("errorDuringRestore") });
    } finally {
      setRestoringId(null);
      setConfirmRestoreId(null);
    }
  };

  useEffect(() => {
    loadStorageHealth();
    loadDatabaseSettings();
  }, []);

  /** Triggers a browser file download from an existing Blob. */
  const triggerDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  /** Fetches a URL, reads the response as a Blob and triggers a download. */
  const fetchAndDownload = async (
    apiUrl: string,
    fallbackFilename: string,
    errorMessage: string
  ) => {
    const res = await fetch(apiUrl);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(extractApiErrorMessage(data, errorMessage));
    }
    const blob = await res.blob();
    const disposition = res.headers.get("Content-Disposition") || "";
    const filenameMatch = disposition.match(/filename="?([^"]+)"?/);
    triggerDownload(blob, filenameMatch?.[1] || fallbackFilename);
  };

  const handleExportJson = async () => {
    setExportLoading(true);
    try {
      await fetchAndDownload(
        "/api/settings/export-json",
        `trouteai-legacy-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
        t("jsonExportFailed")
      );
    } catch (err) {
      console.error("Export JSON failed:", err);
      setImportStatus({
        type: "error",
        message: t("exportFailedWithError", { error: (err as Error).message }),
      });
    } finally {
      setExportLoading(false);
    }
  };

  const handleImportJsonClick = () => {
    jsonInputRef.current?.click();
  };

  const handleJsonSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.name.endsWith(".json")) {
      setImportStatus({
        type: "error",
        message: t("invalidJsonFileType"),
      });
      return;
    }

    // Auto import JSON
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        setImportLoading(true);
        const res = await fetch("/api/settings/import-json", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: e.target?.result as string,
        });
        const data = await res.json();
        if (res.ok) {
          setImportStatus({
            type: "success",
            message: data.message || t("legacyJsonImportSuccess"),
          });
          await loadStorageHealth();
          if (backupsExpanded) await loadBackups();
        } else {
          setImportStatus({
            type: "error",
            message: extractApiErrorMessage(data, t("jsonImportFailed")),
          });
        }
      } catch (err) {
        setImportStatus({ type: "error", message: t("jsonImportError") });
      } finally {
        setImportLoading(false);
        if (jsonInputRef.current) jsonInputRef.current.value = "";
      }
    };
    reader.readAsText(file);
  };

  const handleExport = async () => {
    setExportLoading(true);
    try {
      await fetchAndDownload(
        "/api/db-backups/export",
        `trouteai-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`,
        t("exportFailed")
      );
    } catch (err) {
      console.error("Export failed:", err);
      setImportStatus({
        type: "error",
        message: t("exportFailedWithError", { error: (err as Error).message }),
      });
    } finally {
      setExportLoading(false);
    }
  };

  const handleImportClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.name.endsWith(".sqlite") && !file.name.endsWith(".trbk")) {
      setImportStatus({
        type: "error",
        message: t("invalidFileType"),
      });
      return;
    }
    setPendingImportFile(file);
    setConfirmImport(true);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleImportConfirm = async () => {
    if (!pendingImportFile) return;
    setImportLoading(true);
    setImportStatus({ type: "", message: "" });
    setConfirmImport(false);
    try {
      const arrayBuffer = await pendingImportFile.arrayBuffer();
      const res = await fetch(
        `/api/db-backups/import?filename=${encodeURIComponent(pendingImportFile.name)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            ...(pendingImportFile.name.endsWith(".trbk")
              ? { "x-backup-passphrase": importPass }
              : {}),
          },
          body: arrayBuffer,
        }
      );
      const data = await res.json();
      if (res.ok) {
        setImportStatus({
          type: storageNoticeType(data),
          message: importSuccessMessage(t, data),
        });
        await loadStorageHealth();
        if (backupsExpanded) await loadBackups();
      } else {
        setImportStatus({
          type: "error",
          message: extractApiErrorMessage(data, t("importFailed")),
        });
      }
    } catch {
      setImportStatus({ type: "error", message: t("errorDuringImport") });
    } finally {
      setImportLoading(false);
      setPendingImportFile(null);
      setImportPass("");
    }
  };

  const handleImportCancel = () => {
    setConfirmImport(false);
    setPendingImportFile(null);
    setImportPass("");
  };

  const handleKeyBackup = async () => {
    setExportLoading(true);
    try {
      const res = await fetch("/api/db-backups/exportAll", {
        headers: { "x-backup-passphrase": keyBackupPass },
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(extractApiErrorMessage(data, t("exportFailed")));
      }
      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") || "";
      const filenameMatch = disposition.match(/filename="?([^"]+)"?/);
      triggerDownload(blob, filenameMatch?.[1] || "trouteai-backup-with-key.trbk");
      setKeyBackupOpen(false);
      setKeyBackupPass("");
    } catch (err) {
      setImportStatus({
        type: "error",
        message: t("exportFailedWithError", { error: (err as Error).message }),
      });
    } finally {
      setExportLoading(false);
    }
  };

  const formatBytes = (bytes) => {
    if (!bytes || bytes === 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const formatRelativeTime = (isoString) => {
    if (!isoString) return null;
    const now = new Date();
    const then = new Date(isoString);
    const diffMs = (now as any) - (then as any);
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return t("justNow");
    if (diffMin < 60) return t("minutesAgo", { count: diffMin });
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return t("hoursAgo", { count: diffHr });
    const diffDays = Math.floor(diffHr / 24);
    return t("daysAgo", { count: diffDays });
  };

  const formatBackupReason = (reason) => {
    if (reason === "manual") return t("backupReasonManual");
    if (reason === "pre-restore") return t("backupReasonPreRestore");
    return reason;
  };

  const renderStatusAlert = (status, index) => {
    if (!status.message) return null;
    const isInfo = status.type === "info";
    const isSuccess = status.type === "success";
    const isWarning = status.type === "warning";
    const className =
      "p-3 rounded-lg text-sm " +
      (isSuccess
        ? "bg-success/10 text-success border border-success/20"
        : isWarning
          ? "bg-warning-soft text-warning-text border border-warning/30"
          : isInfo
            ? "bg-primary/10 text-primary-text border border-primary/20"
            : "bg-error/10 text-error border border-error/20");

    return (
      <div key={index} className={className} role="alert">
        <div className="flex items-center gap-2">
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            {isSuccess ? "check_circle" : isWarning ? "warning" : isInfo ? "info" : "error"}
          </span>
          {status.message}
        </div>
      </div>
    );
  };

  const renderDatabaseStatistics = () => {
    if (dbSettingsLoading || !dbSettings?.stats) return null;

    return (
      <section className="mb-4">
        <div className="flex items-end justify-between gap-3">
          <GroupHead title={t("storageDatabaseStatistics")} />
          <Button
            variant="outline"
            onClick={refreshDatabaseStats}
            loading={dbStatsRefreshing}
            icon="refresh"
          >
            {t("refresh")}
          </Button>
        </div>
        <StatGrid wideCols={3}>
          <Stat
            label={t("storageDatabaseSize")}
            value={<>{formatBytes(dbSettings.stats.databaseSizeBytes)}</>}
          />
          <Stat
            label={t("storagePageCount")}
            value={<>{dbSettings.stats.pageCount.toLocaleString()}</>}
          />
          <Stat
            label={t("storageFreelistCount")}
            value={<>{dbSettings.stats.freelistCount.toLocaleString()}</>}
          />
          <Stat
            label={t("storageLastVacuum")}
            value={
              <>
                {dbSettings.stats.lastVacuumAt
                  ? new Date(dbSettings.stats.lastVacuumAt).toLocaleString(locale)
                  : t("never")}
              </>
            }
          />
          <Stat
            label={t("storageLastOptimization")}
            value={
              <>
                {dbSettings.stats.lastOptimizationAt
                  ? new Date(dbSettings.stats.lastOptimizationAt).toLocaleString(locale)
                  : t("never")}
              </>
            }
          />
          <Stat
            label={t("storageIntegrityCheck")}
            value={
              <>
                {dbSettings.stats.integrityCheck === "ok" ? (
                  <span className="text-success">{t("storageIntegrityOk")}</span>
                ) : dbSettings.stats.integrityCheck === "error" ? (
                  <span className="text-error">{t("storageIntegrityError")}</span>
                ) : (
                  t("storageIntegrityNotChecked")
                )}
              </>
            }
          />
        </StatGrid>
      </section>
    );
  };

  const renderBackupList = () => {
    if (!backupsExpanded) return null;

    return (
      <section>
        {backupsLoading ? (
          <Rows>
            <div
              data-easy="row"
              className="flex items-center justify-center gap-2 px-4 py-6 text-sm text-text-muted"
            >
              <span
                className="material-symbols-outlined animate-spin text-[20px]"
                aria-hidden="true"
              >
                progress_activity
              </span>
              {t("loadingBackups")}
            </div>
          </Rows>
        ) : backups.length === 0 ? (
          <Rows>
            <div data-easy="row" className="px-4 py-6 text-center text-sm text-text-muted">
              <span
                className="material-symbols-outlined mb-2 block text-[32px] opacity-40"
                aria-hidden="true"
              >
                folder_off
              </span>
              {t("noBackupsYet")}
            </div>
          </Rows>
        ) : (
          <>
            <div className="mb-2 flex items-center justify-between gap-3">
              <span className="text-xs text-text-muted">
                {t("backupsAvailable", { count: backups.length })}
              </span>
              <button
                type="button"
                onClick={loadBackups}
                className="inline-flex min-h-[var(--tap)] items-center gap-1 rounded-control px-2 text-xs font-semibold text-primary-text hover:underline"
              >
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                  refresh
                </span>
                {t("refresh")}
              </button>
            </div>
            <Rows>
              {backups.map((backup) => (
                <div
                  key={backup.id}
                  data-easy="row"
                  className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3"
                >
                  <div className="min-w-0 flex-1 basis-48">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-[13.5px] font-[550] text-text-main">
                        {new Date(backup.createdAt).toLocaleString(locale)}
                      </span>
                      <StatePill
                        kind={
                          backup.reason === "pre-restore"
                            ? "warn"
                            : backup.reason === "manual"
                              ? "ok"
                              : "off"
                        }
                      >
                        {formatBackupReason(backup.reason)}
                      </StatePill>
                    </div>
                    <p className="mt-0.5 text-[12.5px] text-text-muted">
                      {t("connectionsCount", { count: backup.connectionCount })} •{" "}
                      {formatBytes(backup.size)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {confirmRestoreId === backup.id ? (
                      <>
                        <span className="text-xs font-medium text-warning-text">
                          {t("confirm")}
                        </span>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => handleRestore(backup.id)}
                          loading={restoringId === backup.id}
                          className="!bg-warning hover:!bg-warning"
                        >
                          {t("yes")}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setConfirmRestoreId(null)}
                        >
                          {t("no")}
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        icon="restore"
                        onClick={() => setConfirmRestoreId(backup.id)}
                      >
                        {t("restore")}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </Rows>
          </>
        )}
      </section>
    );
  };

  const renderRetentionSettings = () => {
    if (dbSettingsLoading || !dbSettings) return null;

    const retentionFields = [
      ["quotaSnapshots", t("retentionQuotaSnapshots"), 7],
      ["compressionAnalytics", t("retentionCompressionAnalytics"), 30],
      ["callLogs", t("retentionCallLogs"), 30],
      ["usageHistory", t("retentionUsageHistory"), 30],
      ["memoryEntries", t("retentionMemoryEntries"), 30],
    ];

    return (
      <>
        <section>
          <GroupHead title={t("storageRetentionCleanup")} />
          <Rows>
            <div data-easy="row" className="px-4 py-3">
              <p className="text-[12.5px] leading-snug text-text-muted">
                {t("storageRetentionCleanupDesc")}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <StatePill kind="off">
                  {t("retentionCallDays", { count: storageHealth.retentionDays.call })}
                </StatePill>
                <StatePill kind="off">
                  {t("retentionAppDays", { count: storageHealth.retentionDays.app })}
                </StatePill>
                <StatePill kind="off">
                  {t("retentionRows", {
                    count: (storageHealth.tableMaxRows?.callLogs ?? 100000).toLocaleString(),
                  })}
                </StatePill>
              </div>
            </div>
            {retentionFields.map(([key, label, fallback]) => (
              <FieldBlock key={String(key)} title={label}>
                <input
                  type="number"
                  aria-label={String(label)}
                  min="1"
                  max="365"
                  value={dbSettings.retention[key]}
                  onChange={(e) =>
                    setDbSettings({
                      ...dbSettings,
                      retention: {
                        ...dbSettings.retention,
                        [key]: parseInt(e.target.value) || fallback,
                      },
                    })
                  }
                  className="min-h-[var(--tap)] w-32 rounded-control border border-border-strong bg-surface px-3 text-[16px] text-text-main focus:border-primary focus:outline-none sm:text-sm"
                />
              </FieldBlock>
            ))}
            <div data-easy="row" className="px-4 py-3">
              <Button variant="primary" onClick={saveDatabaseSettings} loading={dbSettingsSaving}>
                {t("saveRetentionSettings")}
              </Button>
            </div>
          </Rows>
        </section>
        <DatabaseBackupRetentionCard
          title={t("storageDatabaseBackups")}
          className="mb-0"
          storageHealth={storageHealth}
          backupCleanupOptions={backupCleanupOptions}
          setBackupCleanupOptions={setBackupCleanupOptions}
          saveBackupRetentionLoading={saveBackupRetentionLoading}
          backupRetentionStatus={backupRetentionStatus}
          setBackupRetentionStatus={setBackupRetentionStatus}
          cleanupBackupsLoading={cleanupBackupsLoading}
          cleanupBackupsStatus={cleanupBackupsStatus}
          onSaveRetention={handleSaveBackupRetention}
          onCleanupBackups={handleCleanupBackups}
        />
      </>
    );
  };

  const groupDirty = (group: "optimization" | "aggregation") =>
    Boolean(
      dbSettings &&
      dbSettingsBase &&
      JSON.stringify(dbSettings[group]) !== JSON.stringify(dbSettingsBase[group])
    );

  const renderGroupSave = (group: "optimization" | "aggregation", label: string) => {
    const dirty = groupDirty(group);
    return (
      <div data-easy="row" className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
        {dirty && (
          <Button
            variant="secondary"
            onClick={() => setDbSettings({ ...dbSettings, [group]: dbSettingsBase[group] })}
            disabled={dbSettingsSaving}
          >
            {tc("cancel")}
          </Button>
        )}
        <Button
          variant="primary"
          icon="save"
          onClick={saveDatabaseSettings}
          loading={dbSettingsSaving}
          disabled={!dirty}
        >
          {label}
        </Button>
      </div>
    );
  };

  const renderOptimizationSettings = () => {
    if (dbSettingsLoading || !dbSettings) return null;

    const setOptimization = (patch: Record<string, unknown>) =>
      setDbSettings({
        ...dbSettings,
        optimization: { ...dbSettings.optimization, ...patch },
      });

    return (
      <section>
        <GroupHead title={t("storageOptimizationSettings")} />
        <Rows>
          <FieldBlock title={t("storageAutoVacuumMode")} sub={t("storageAutoVacuumModeDesc")}>
            <select
              aria-label={t("storageAutoVacuumMode")}
              value={dbSettings.optimization.autoVacuumMode}
              onChange={(e) =>
                setOptimization({
                  autoVacuumMode: e.target.value as "NONE" | "FULL" | "INCREMENTAL",
                })
              }
              className={SELECT_CLASS}
            >
              <option value="NONE">{t("storageJournalModeNone")}</option>
              <option value="FULL">{t("storageJournalModeFull")}</option>
              <option value="INCREMENTAL">{t("storageJournalModeIncremental")}</option>
            </select>
          </FieldBlock>
          <FieldBlock title={t("storageScheduledVacuum")} sub={t("storageScheduledVacuumDesc")}>
            <select
              aria-label={t("storageScheduledVacuum")}
              value={dbSettings.optimization.scheduledVacuum}
              onChange={(e) =>
                setOptimization({
                  scheduledVacuum: e.target.value as "never" | "daily" | "weekly" | "monthly",
                })
              }
              className={SELECT_CLASS}
            >
              <option value="never">{t("storageVacuumNever")}</option>
              <option value="daily">{t("storageVacuumDaily")}</option>
              <option value="weekly">{t("storageVacuumWeekly")}</option>
              <option value="monthly">{t("storageVacuumMonthly")}</option>
            </select>
          </FieldBlock>
          <FieldBlock title={t("storageVacuumHour")} sub={t("storageVacuumHourDesc")}>
            <input
              type="number"
              aria-label={t("storageVacuumHour")}
              min="0"
              max="23"
              value={dbSettings.optimization.vacuumHour}
              onChange={(e) => {
                // 0 is midnight, a real hour; only an empty field falls back to 2.
                const hour = parseInt(e.target.value);
                setOptimization({ vacuumHour: Number.isNaN(hour) ? 2 : hour });
              }}
              className={INPUT_CLASS}
            />
          </FieldBlock>
          <SwitchRow
            title={t("storageOptimizeOnStartup")}
            sub={t("storageOptimizeOnStartupDesc")}
            checked={dbSettings.optimization.optimizeOnStartup}
            onChange={(v) => setOptimization({ optimizeOnStartup: v })}
          />
        </Rows>
        <Fold title={t("storageDeveloperDetails")} flush>
          <Rows flat>
            <FieldBlock title={t("storagePageSize")} sub={t("storagePageSizeDesc")}>
              <input
                type="number"
                aria-label={t("storagePageSize")}
                min="512"
                max="65536"
                step="512"
                value={dbSettings.optimization.pageSize}
                onChange={(e) => setOptimization({ pageSize: parseInt(e.target.value) || 4096 })}
                className={INPUT_CLASS}
              />
            </FieldBlock>
            <FieldBlock title={t("storageCacheSizeKb")} sub={t("storageCacheSizeDesc")}>
              <input
                type="number"
                aria-label={t("storageCacheSizeKb")}
                min="1"
                step="1024"
                value={dbSettings.optimization.cacheSize}
                onChange={(e) => setOptimization({ cacheSize: parseInt(e.target.value) || 16384 })}
                className={INPUT_CLASS}
              />
            </FieldBlock>
          </Rows>
        </Fold>
        <div className="mt-2.5">
          <Rows>{renderGroupSave("optimization", t("storageSaveOptimization"))}</Rows>
        </div>
      </section>
    );
  };

  const renderCompressionAggregationSettings = () => {
    if (dbSettingsLoading || !dbSettings) return null;

    const setAggregation = (patch: Record<string, unknown>) =>
      setDbSettings({
        ...dbSettings,
        aggregation: { ...dbSettings.aggregation, ...patch },
      });

    return (
      <section>
        <GroupHead title={t("storageCompressionAggregation")} />
        <Rows>
          <SwitchRow
            title={t("storageEnableAggregation")}
            sub={t("storageEnableAggregationDesc")}
            checked={dbSettings.aggregation.enabled}
            onChange={(v) => setAggregation({ enabled: v })}
          />
          <FieldBlock title={t("storageRawDataRetention")} sub={t("storageRawDataRetentionDesc")}>
            <input
              type="number"
              aria-label={t("storageRawDataRetention")}
              min="1"
              max="365"
              value={dbSettings.aggregation.rawDataRetentionDays}
              onChange={(e) =>
                setAggregation({ rawDataRetentionDays: parseInt(e.target.value) || 30 })
              }
              className={INPUT_CLASS}
            />
          </FieldBlock>
          <FieldBlock title={t("storageGranularity")} sub={t("storageGranularityDesc")}>
            <select
              aria-label={t("storageGranularity")}
              value={dbSettings.aggregation.granularity}
              onChange={(e) =>
                setAggregation({ granularity: e.target.value as "hourly" | "daily" | "weekly" })
              }
              className={SELECT_CLASS}
            >
              <option value="hourly">{t("storageHourly")}</option>
              <option value="daily">{t("storageDaily")}</option>
              <option value="weekly">{t("storageWeekly")}</option>
            </select>
          </FieldBlock>
          {renderGroupSave("aggregation", t("storageSaveAggregation"))}
        </Rows>
      </section>
    );
  };

  return (
    <div className="flex flex-col">
      <div className="mb-3 flex items-center gap-3">
        <div className="flex-1">
          <p className="text-[12.5px] text-text-muted">{t("allDataLocal")}</p>
        </div>
        <Badge variant="success" size="sm">
          {storageHealth.driver || "json"}
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-3 mb-4">
        <div className="rounded-card bg-surface p-4 shadow-[var(--shadow-1)]">
          <p className="text-xs font-medium text-text-muted mb-1">{t("databasePath")}</p>
          <p className="text-sm font-mono text-text-main break-all">
            {storageHealth.dbPath || "~/.trouteai/storage.sqlite"}
          </p>
        </div>
      </div>

      {renderDatabaseStatistics()}

      <section>
        <GroupHead title={t("export")} />
        <Rows>
          <DataActionRow
            title={t("exportDatabase")}
            sub={t("storageExportDatabaseDesc")}
            label={t("storageButtonDownload")}
            busy={exportLoading}
            onClick={handleExport}
          />
          <DataActionRow
            title={t("exportAll")}
            sub={t("storageExportAllDesc")}
            label={t("storageButtonDownload")}
            busy={exportLoading}
            onClick={async () => {
              setExportLoading(true);
              try {
                await fetchAndDownload(
                  "/api/db-backups/exportAll",
                  "trouteai-full-backup.tar.gz",
                  t("exportFailed")
                );
              } catch (err) {
                setImportStatus({
                  type: "error",
                  message: t("fullExportFailedWithError", { error: (err as Error).message }),
                });
              } finally {
                setExportLoading(false);
              }
            }}
          />
          <DataActionRow
            title={t("backupWithKey")}
            sub={t("storageBackupWithKeyDesc")}
            label={t("storageButtonDownload")}
            busy={exportLoading}
            onClick={() => setKeyBackupOpen((v) => !v)}
          />
          {keyBackupOpen && (
            <div data-easy="row" className="flex flex-wrap items-end gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 basis-60">
                <Input
                  type="password"
                  label={t("backupPassphrase")}
                  hint={t("backupPassphraseHint")}
                  autoComplete="new-password"
                  value={keyBackupPass}
                  onChange={(e) => setKeyBackupPass(e.target.value)}
                  minLength={12}
                />
              </div>
              <Button
                variant="primary"
                size="sm"
                loading={exportLoading}
                disabled={keyBackupPass.length < 12}
                onClick={handleKeyBackup}
              >
                {t("storageButtonDownload")}
              </Button>
            </div>
          )}
          <DataActionRow
            title={t("exportJson")}
            sub={t("storageExportJsonDesc")}
            label={t("storageButtonDownload")}
            busy={exportLoading}
            onClick={handleExportJson}
          />
          <DataActionRow
            title={t("importDatabase")}
            sub={t("storageImportDatabaseDesc")}
            label={t("storageButtonChoose")}
            busy={importLoading}
            onClick={handleImportClick}
          />
          <DataActionRow
            title={t("importJson")}
            sub={t("storageImportJsonDesc")}
            label={t("storageButtonChoose")}
            busy={importLoading}
            onClick={handleImportJsonClick}
          />
        </Rows>
        <input
          ref={fileInputRef}
          type="file"
          accept=".sqlite,.trbk"
          className="hidden"
          onChange={handleFileSelected}
        />
        <input
          ref={jsonInputRef}
          type="file"
          accept=".json"
          className="hidden"
          onChange={handleJsonSelected}
        />

        {confirmImport && pendingImportFile && (
          <div className="mt-3 rounded-card border border-warning/30 bg-warning-soft p-4">
            <div className="flex items-start gap-3">
              <span
                className="material-symbols-outlined mt-0.5 text-[20px] text-warning-text"
                aria-hidden="true"
              >
                warning
              </span>
              <div className="min-w-0 flex-1">
                <p className="mb-1 text-sm font-medium text-warning-text">{t("confirmDbImport")}</p>
                <p className="mb-2 break-words text-xs text-text-muted">
                  {t("confirmDbImportDesc", { file: pendingImportFile.name })}
                </p>
                {pendingImportFile.name.endsWith(".trbk") && (
                  <div className="mb-2 max-w-sm">
                    <Input
                      type="password"
                      label={t("backupPassphrase")}
                      autoComplete="off"
                      value={importPass}
                      onChange={(e) => setImportPass(e.target.value)}
                    />
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={handleImportConfirm}
                    className="!bg-warning hover:!bg-warning"
                  >
                    {t("yesImport")}
                  </Button>
                  <Button variant="outline" size="sm" onClick={handleImportCancel}>
                    {tc("cancel")}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}

        {importStatus.message && <div className="mt-3">{renderStatusAlert(importStatus, 0)}</div>}
      </section>

      <section>
        <GroupHead title={t("maintenance") || "Maintenance"} />
        <Rows>
          <DataActionRow
            title={t("clearCache") || "Clear Cache"}
            sub={t("storageClearCacheDesc")}
            label={t("storageButtonRun")}
            busy={clearCacheLoading}
            onClick={handleClearCache}
          />
          <DataActionRow
            title={t("purgeExpiredLogs") || "Purge Expired Logs"}
            sub={t("storagePurgeExpiredLogsDesc")}
            label={t("storageButtonRun")}
            busy={purgeLogsLoading}
            onClick={handlePurgeExpiredLogs}
          />
          <DataActionRow
            title={t("manualVacuum")}
            sub={t("storageManualVacuumDesc")}
            label={t("storageButtonRun")}
            busy={manualVacuumLoading}
            onClick={handleManualVacuum}
          />
          <DataActionRow
            title={t("purgeQuotaSnapshots")}
            sub={t("storagePurgeQuotaSnapshotsDesc")}
            label={t("storageButtonRun")}
            busy={purgeQuotaSnapshotsLoading}
            onClick={handlePurgeQuotaSnapshots}
          />
          <DataActionRow
            title={t("purgeCallLogs")}
            sub={t("storagePurgeCallLogsDesc")}
            label={t("storageButtonRun")}
            busy={purgeCallLogsLoading}
            onClick={handlePurgeCallLogs}
          />
          <DataActionRow
            title={t("purgeDetailedLogs")}
            sub={t("storagePurgeDetailedLogsDesc")}
            label={t("storageButtonRun")}
            busy={purgeDetailedLogsLoading}
            onClick={handlePurgeDetailedLogs}
          />
          <DataActionRow
            title={t("resetUsageData") || "Reset Usage Data"}
            sub={t("storageResetUsageDesc")}
            label={t("reset") || "Reset"}
            busy={resetUsageLoading}
            danger
            onClick={openResetUsageModal}
          />
        </Rows>
        <div className="mt-3 flex flex-col gap-2">
          {[
            clearCacheStatus,
            purgeLogsStatus,
            manualVacuumStatus,
            purgeQuotaSnapshotsStatus,
            purgeCallLogsStatus,
            purgeDetailedLogsStatus,
            resetUsageStatus,
          ].map(renderStatusAlert)}
        </div>
      </section>

      <section>
        <GroupHead title={t("lastBackup")} />
        <Rows>
          <div data-easy="row" className="flex min-h-12 items-center gap-3 px-4 py-2.5">
            <span className="material-symbols-outlined text-[20px] text-warning" aria-hidden="true">
              schedule
            </span>
            <p className="min-w-0 flex-1 text-[13px] text-text-main">
              {storageHealth.lastBackupAt
                ? new Date(storageHealth.lastBackupAt).toLocaleString(locale) +
                  " (" +
                  formatRelativeTime(storageHealth.lastBackupAt) +
                  ")"
                : t("noBackupYet")}
            </p>
          </div>
          <div data-easy="row" className="flex flex-wrap gap-2 px-4 py-3">
            <Button
              variant="outline"
              icon="backup"
              onClick={handleManualBackup}
              loading={manualBackupLoading}
            >
              {t("backupNow")}
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setBackupsExpanded(!backupsExpanded);
                if (!backupsExpanded && backups.length === 0) loadBackups();
              }}
            >
              {backupsExpanded ? t("hide") : t("viewBackups")}
            </Button>
          </div>
        </Rows>
      </section>

      {manualBackupStatus.message && (
        <div className="mb-4">{renderStatusAlert(manualBackupStatus, 0)}</div>
      )}
      {restoreStatus.message && <div className="mb-4">{renderStatusAlert(restoreStatus, 1)}</div>}
      {renderBackupList()}

      {renderRetentionSettings()}
      {renderOptimizationSettings()}
      {renderCompressionAggregationSettings()}

      <ConfirmModal
        isOpen={resetUsageModalOpen}
        onClose={() => !resetUsageLoading && setResetUsageModalOpen(false)}
        onConfirm={handleResetUsageHistory}
        title={t("resetUsageData") || "Reset Usage Data"}
        message={
          <div className="space-y-3">
            <p className="text-text-muted">
              {t("resetUsageDataDesc") ||
                "Select how far back you want to delete usage, request logs, and analytics data. Provider configuration, connections, API keys, combos, and settings are preserved. This action cannot be undone."}
            </p>
            <select
              value={resetUsagePeriod}
              onChange={(e) => setResetUsagePeriod(e.target.value)}
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text-main focus:outline-none focus:ring-2 focus:ring-error/40"
            >
              {RESET_USAGE_PERIOD_VALUES.map((value) => (
                <option key={value} value={value}>
                  {t(`resetUsagePeriod_${value}`) || value}
                </option>
              ))}
            </select>
          </div>
        }
        confirmText={resetUsageLoading ? t("resetting") || "Resetting..." : t("reset") || "Reset"}
        variant="danger"
        loading={resetUsageLoading}
      />
    </div>
  );
}
