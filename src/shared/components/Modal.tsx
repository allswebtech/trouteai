"use client";

import { useEffect, useRef, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { cn } from "@/shared/utils/cn";
import Button, { type ButtonVariant } from "./Button";

// Preset for content-heavy modals: caps height on the OUTERMOST dialog
// wrapper only (single scroll owner) and keeps the inner body plain (no
// independent max-h/overflow), avoiding a double height cap that clips content.
export const TALL_MODAL_PROPS = {
  className: "",
  bodyClassName: "px-4 pb-6 pt-1.5 sm:px-6",
};

// The open sheets in the order they opened; the last one is on top.
const openSheets: object[] = [];

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  /** One muted line under the title. */
  sub?: React.ReactNode;
  children?: React.ReactNode;
  /** The actions row (sticky at the bottom): Cancel first, the act last. */
  footer?: React.ReactNode;
  size?: "sm" | "md" | "lg" | "xl" | "full";
  /** Kept so old calls compile; a press on the backdrop only nudges the sheet. */
  closeOnOverlay?: boolean;
  showCloseButton?: boolean;
  className?: string;
  bodyClassName?: string;
  compactHeader?: boolean;
  maxWidth?: string;
}

interface ConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title?: React.ReactNode;
  message: React.ReactNode;
  confirmText?: React.ReactNode;
  cancelText?: React.ReactNode;
  variant?: ButtonVariant;
  loading?: boolean;
}

export default function Modal({
  isOpen,
  onClose,
  title,
  sub,
  children,
  footer,
  size = "md",
  showCloseButton = true,
  className,
  bodyClassName,
  compactHeader = false,
}: ModalProps) {
  const t = useTranslations("common");
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [nudge, setNudge] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // Under 640 px the sheet comes up from the bottom; from 640 px it is centred.
  const sizes = {
    sm: "sm:max-w-[400px]",
    md: "sm:max-w-[480px]",
    lg: "sm:max-w-[640px]",
    xl: "sm:max-w-[760px]",
    full: "sm:max-w-[920px] max-sm:h-dvh max-sm:max-h-dvh max-sm:rounded-none",
  };

  // Lock body scroll and tell the phone bar to hide while a sheet is open.
  useEffect(() => {
    if (!isOpen) return;
    const body = document.body;
    const count = Number(body.dataset.sheets || "0") + 1;
    body.dataset.sheets = String(count);
    body.classList.add("sheet-open");
    body.style.overflow = "hidden";
    return () => {
      const left = Math.max(0, Number(body.dataset.sheets || "1") - 1);
      body.dataset.sheets = String(left);
      if (left === 0) {
        body.classList.remove("sheet-open");
        body.style.overflow = "";
      }
    };
  }, [isOpen]);

  // Escape closes; focus goes to the first field, else Cancel; it returns to the opener.
  useEffect(() => {
    if (!isOpen) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    // Only the sheet on top closes: a picker opened over a form must not close the form too.
    const token = {};
    openSheets.push(token);
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && openSheets[openSheets.length - 1] === token) onCloseRef.current();
    };
    document.addEventListener("keydown", handleEscape);
    const timer = setTimeout(() => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      const field = dialog.querySelector<HTMLElement>(
        '[data-modal-body] input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([disabled]), [data-modal-body] select:not([disabled]), [data-modal-body] textarea:not([disabled])'
      );
      const first =
        field ||
        dialog.querySelector<HTMLElement>("[data-modal-actions] button:not([disabled])") ||
        dialog.querySelector<HTMLElement>("button, [href], [tabindex]:not([tabindex='-1'])");
      if (!dialog.contains(document.activeElement)) first?.focus();
    }, 50);
    return () => {
      const at = openSheets.indexOf(token);
      if (at !== -1) openSheets.splice(at, 1);
      document.removeEventListener("keydown", handleEscape);
      clearTimeout(timer);
      const opener = openerRef.current;
      if (opener?.isConnected) setTimeout(() => opener.focus(), 0);
    };
  }, [isOpen]);

  // Focus trap
  useEffect(() => {
    if (!isOpen || !dialogRef.current) return;
    const dialog = dialogRef.current;
    const focusableSelector =
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const handleTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>(focusableSelector)];
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener("keydown", handleTab);
    return () => dialog.removeEventListener("keydown", handleTab);
  }, [isOpen]);

  if (!isOpen) return null;

  // A press on the backdrop does not close the sheet: it only nudges it.
  const onBackdrop = () => {
    setNudge(true);
    setTimeout(() => setNudge(false), 240);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <div
        className="anim-fade-in absolute inset-0 bg-[var(--overlay)] backdrop-blur-[4px]"
        onClick={onBackdrop}
        aria-hidden="true"
      />

      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        className={cn(
          "relative flex w-full max-h-[88dvh] flex-col bg-surface shadow-[var(--shadow-2)]",
          "max-sm:anim-sheet-up max-sm:rounded-t-[20px] sm:anim-rise-in sm:rounded-modal",
          nudge && "anim-nudge",
          sizes[size],
          className
        )}
      >
        <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-sm bg-border-strong sm:hidden" aria-hidden="true" />
        {(title || showCloseButton) && (
          <div
            className={cn(
              "flex items-start justify-between gap-3",
              compactHeader ? "px-4 pt-3 pb-2" : "px-4 pt-3 pb-2 sm:px-6 sm:pt-5"
            )}
          >
            <div className="min-w-0">
              {title && (
                <h2
                  id={titleId}
                  className="truncate text-base font-bold text-text-main min-w-0"
                >
                  {title}
                </h2>
              )}
              {sub && <p className="mt-0.5 text-[13px] text-text-muted">{sub}</p>}
            </div>
            {showCloseButton && (
              <button
                type="button"
                onClick={onClose}
                aria-label={t("close")}
                className="easy-iconbtn shrink-0"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  close
                </span>
              </button>
            )}
          </div>
        )}

        <div
          data-modal-body
          className={cn(
            "min-h-0 flex-1 overflow-y-auto text-sm",
            bodyClassName ?? "px-4 pb-6 pt-1.5 sm:px-6"
          )}
        >
          {children}
        </div>

        {footer && (
          <div
            data-modal-actions
            className="flex flex-wrap items-center gap-2 border-t border-border bg-surface px-4 pt-3 pb-[calc(12px+env(safe-area-inset-bottom))] sm:justify-end sm:px-6 sm:rounded-b-modal max-sm:[&>button]:min-h-12! max-sm:[&>button]:flex-1"
          >
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

// Confirm Modal helper
export function ConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title,
  message,
  confirmText,
  cancelText,
  variant = "danger",
  loading = false,
}: ConfirmModalProps) {
  const t = useTranslations("common");
  const resolvedTitle = title ?? t("confirmTitle");
  const resolvedConfirmText = confirmText ?? t("confirmAction");
  const resolvedCancelText = cancelText ?? t("cancel");

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={resolvedTitle}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            {resolvedCancelText}
          </Button>
          <Button variant={variant} onClick={onConfirm} loading={loading}>
            {resolvedConfirmText}
          </Button>
        </>
      }
    >
      <p className="text-sm text-text-muted">{message}</p>
    </Modal>
  );
}
