"use client";

import { useState, useEffect, useRef, useMemo } from "react";
import { useTranslations } from "next-intl";
import JsonTree from "@/shared/components/JsonTree";
import { useTimestampTitles } from "@/shared/hooks/useTimestampTitles";
import { JsonTreeExpandControls } from "@/shared/components/JsonTreeExpandControls";
import { useJsonTreeExpandLevel } from "@/store/jsonTreeExpandStore";
import { cn } from "@/shared/utils/cn";
import Button from "./Button";
import Icon from "./Icon";
import {
  isPipelineSizeLimitMarker,
  isSizeLimitOmissionMarker,
} from "@/shared/constants/callLogSizeLimitMarkers";

// ─── Size-limit omission detection ─────────────────────────────────
// A size-limited call-log artifact does not simply drop a payload -- it writes
// an explicit marker in its place (see callLogArtifacts.ts's
// omitOversizedPipeline()/buildMinimalArtifactForSizeLimit()). Before this fix
// the detail view fed that marker straight into the generic JSON/`<pre>`
// renderer, so a size-limit omission was indistinguishable from a real
// upstream error or a genuinely empty payload -- a silent fallback. These
// helpers turn the marker into an explicit, labeled notice instead.

/** Builds the pipeline payload sections, replacing the `error` marker object
 * left by a size-limited pipeline capture with an explicit notice entry
 * instead of letting it render as if it were a real pipeline error. */
export function buildPipelinePayloadSections(entries, pipelinePayloads) {
  return entries
    .map(([key, title]) => {
      const value = pipelinePayloads?.[key];
      if (key === "error" && isPipelineSizeLimitMarker(value)) {
        return { key, title, json: null, notice: true };
      }
      if (value === null || value === undefined) return { key, title, json: null, notice: false };
      let json;
      try {
        json = JSON.stringify(value, null, 2);
      } catch {
        json = String(value);
      }
      return { key, title, json, notice: false };
    })
    .filter((section) => section.json || section.notice);
}

/** True when a top-level requestBody/responseBody was replaced by the
 * size-limit omission placeholder string rather than genuinely absent. */
export function isBodySizeLimitOmission(value) {
  return isSizeLimitOmissionMarker(value);
}

// A "copied" flag that resets itself after a short delay. The reset timer is cleared on unmount:
// left running, it fired after the component (and, in tests, jsdom) was gone.
// PayloadSection, StreamSection and the panel's "copy all" share it.
export function useTransientFlag(resetMs = 2000) {
  const [active, setActive] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    []
  );
  const trigger = () => {
    setActive(true);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setActive(false);
    }, resetMs);
  };
  return [active, trigger] as const;
}

// ─── Payload Code Block ─────────────────────────────────────────────────────
// Renders parsed payloads as a collapsible JSON tree (the kit JsonTree) so
// deeply nested request/response bodies (tool args, message arrays) can be
// collapsed instead of scrolled through as one raw text dump. Falls back to
// the plain <pre> dump for anything that isn't valid JSON (e.g. a captured
// error string), since json is display text sourced from JSON.stringify with
// a String() fallback on failure -- it is not guaranteed parseable.
// `notice`, when true, takes over rendering entirely: it means `json` is not a
// real payload but a size-limit omission marker that must be shown as
// an explicit, labeled notice rather than a generic JSON/error dump.

export function PayloadSection({
  title,
  sectionId,
  json,
  notice = false,
  onCopy,
  collapsible = true,
  defaultOpen = true,
}) {
  const t = useTranslations("requestLogger.detail");
  const resolvedSectionId = sectionId || title;
  const expandLevel = useJsonTreeExpandLevel(resolvedSectionId);
  const [copied, flashCopied] = useTransientFlag();
  const [open, setOpen] = useState(defaultOpen);
  const treeContainerRef = useRef(null);

  const parsedJson = useMemo(() => {
    if (typeof json !== "string") return null;
    try {
      const value = JSON.parse(json);
      return value !== null && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }, [json]);

  const handleCopy = async () => {
    const success = await onCopy();
    if (success !== false) flashCopied();
  };

  useTimestampTitles(treeContainerRef, open && parsedJson !== null);

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-3">
          <h3 className="text-2xs text-text-muted uppercase">{title}</h3>
          {collapsible && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setOpen((v) => !v)}
              className="size-6 min-h-6 text-text-muted"
              aria-expanded={open}
              aria-label={open ? t("collapse", { title }) : t("expand", { title })}
            >
              <Icon name={open ? "expand_less" : "expand_more"} size={16} />
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          {!notice && (
            <Button
              variant="ghost"
              size="sm"
              onClick={handleCopy}
              className="h-7 min-h-7 px-2 text-xs text-text-muted"
              aria-label={t("copyTitle", { title })}
            >
              <Icon name={copied ? "check" : "content_copy"} size={14} />
              {copied ? t("copied") : t("copy")}
            </Button>
          )}
          {parsedJson !== null && <JsonTreeExpandControls sectionId={resolvedSectionId} />}
        </div>
      </div>
      {open && notice && (
        <div className="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 p-4 text-xs text-warning">
          <Icon name="warning" size={16} />
          <span>{t("payloadSizeLimitOmitted")}</span>
        </div>
      )}
      {open && !notice && parsedJson !== null && (
        <div
          ref={treeContainerRef}
          className="max-h-150 overflow-auto rounded-xl border border-border bg-surface-2 p-4 font-mono text-xs"
        >
          <JsonTree
            value={parsedJson}
            expandDepth={expandLevel}
            showControls={false}
            aria-label={title}
          />
        </div>
      )}
      {open && !notice && parsedJson === null && (
        <pre className="max-h-150 overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-surface-2 p-4 font-mono text-xs leading-relaxed text-text-main">
          {json}
        </pre>
      )}
    </div>
  );
}
