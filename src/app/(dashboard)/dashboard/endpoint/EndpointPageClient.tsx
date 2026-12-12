"use client";

import Icon from "@/shared/components/Icon";
import { Badge } from "@trouteai/ui-kit/badge";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { PageHeader } from "@trouteai/ui-kit/page-header";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import { CardSkeleton } from "@/shared/components/Loading";
import Modal from "@/shared/components/Modal";
import { cn } from "@/shared/utils/cn";
import Toggle from "@/shared/components/Toggle";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { isPublicDisplayBaseUrl, useDisplayBaseUrl } from "@/shared/hooks";
import { useTranslations } from "next-intl";
import { useNotificationStore } from "@/store/notificationStore";
import { extractApiErrorMessage } from "@/shared/http/apiErrorMessage";
import VscodeTokenAliasCard from "./VscodeTokenAliasCard";

type TranslationValues = Record<string, string | number | boolean | Date>;
type APIPageClientProps = {
  machineId: string;
};

type EndpointProviderSummary = {
  id: string;
  provider: {
    name: string;
    alias?: string;
  };
};

type EndpointModelSummary = {
  id: string;
  owned_by?: string;
  parent?: string;
  type?: string;
  custom?: boolean;
  root?: string;
};

/**
 * Copy handlers report whether the write succeeded; useCopyToClipboard returns
 * Promise<boolean>. Promise<boolean> is not assignable to Promise<void>, so the
 * type has to admit the boolean even though most call sites ignore it.
 */
type CopyHandler = (text: string, key?: string) => void | Promise<boolean>;

function runEndpointBackgroundTask(taskName: string, task: () => Promise<unknown>) {
  void task().catch((error) => {
    console.log("Error running endpoint background task:", taskName, error);
  });
}

export default function APIPageClient({ machineId }: Readonly<APIPageClientProps>) {
  const [resolvedMachineId, setResolvedMachineId] = useState(machineId || "");
  const t = useTranslations("endpoint");
  const tc = useTranslations("common");
  const [loading, setLoading] = useState(true);

  // Endpoints / models state
  const [allModels, setAllModels] = useState([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState(false);

  const [selectedProvider, setSelectedProvider] = useState(null); // for provider models popup
  const [searchProviders, setSearchProviders] = useState<any[]>([]);
  const [localApiUrl, setLocalApiUrl] = useState(
    typeof window !== "undefined" ? `${window.location.origin}/v1` : "http://localhost:20017/v1"
  );
  const [lanUrls, setLanUrls] = useState<string[]>([]);
  const [customSystemPromptEnabled, setCustomSystemPromptEnabled] = useState(false);
  const [customSystemPrompt, setCustomSystemPrompt] = useState("");
  const notify = useNotificationStore();
  // The prompt goes into every request, so its saves are debounced and chained: the newest
  // value is always the one saved last, and a refused save puts back the last saved value.
  const savedPromptRef = useRef("");
  const latestPromptRef = useRef("");
  const promptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const promptChainRef = useRef<Promise<void>>(Promise.resolve());

  const { copied, copy } = useCopyToClipboard();

  const translateOrFallback = useCallback(
    (key: string, fallback: string, values?: TranslationValues) => {
      try {
        const message = values ? t(key as never, values as never) : t(key as never);
        if (!message || message === key || message === `endpoint.${key}`) {
          return fallback;
        }
        return message;
      } catch {
        return fallback;
      }
    },
    [t]
  );

  const fetchSearchProviders = async () => {
    try {
      const res = await fetch("/api/search/providers");
      if (res.ok) {
        const data = await res.json();
        setSearchProviders(data.providers || []);
      }
    } catch {
      // Search endpoint may not be available
    }
  };

  const fetchModels = async () => {
    setModelsLoading(true);
    setModelsError(false);
    try {
      const res = await fetch("/v1/models");
      if (res.ok) {
        const data = await res.json();
        setAllModels(data.data || []);
      } else {
        setModelsError(true);
      }
    } catch (e) {
      console.log("Error fetching models:", e);
      setModelsError(true);
    } finally {
      setModelsLoading(false);
    }
  };

  // Categorize models by endpoint type
  // Filter out parent models (models with parent field set) to avoid showing duplicates
  const endpointData = useMemo(() => {
    const chat = allModels.filter((m) => !m.type && !m.parent);
    const embeddings = allModels.filter((m) => m.type === "embedding" && !m.parent);
    const images = allModels.filter((m) => m.type === "image" && !m.parent);
    const video = allModels.filter((m) => m.type === "video" && !m.parent);
    const rerank = allModels.filter((m) => m.type === "rerank" && !m.parent);
    const audioTranscription = allModels.filter(
      (m) => m.type === "audio" && m.subtype === "transcription" && !m.parent
    );
    const audioSpeech = allModels.filter(
      (m) => m.type === "audio" && m.subtype === "speech" && !m.parent
    );
    const moderation = allModels.filter((m) => m.type === "moderation" && !m.parent);
    const music = allModels.filter((m) => m.type === "music" && !m.parent);
    return {
      chat,
      embeddings,
      images,
      video,
      rerank,
      audioTranscription,
      audioSpeech,
      moderation,
      music,
    };
  }, [allModels]);

  const totalEndpointModelCount = useMemo(
    () => Object.values(endpointData).reduce((acc, models) => acc + models.length, 0),
    [endpointData]
  );

  const availableEndpointCount = useMemo(() => {
    const chatCount = endpointData.chat.length > 0 ? 4 : 0; // chat + responses + completions + messages
    const imageCount = endpointData.images.length > 0 ? 2 : 0; // image gen + image edits
    const otherMedia = [
      endpointData.embeddings,
      endpointData.audioTranscription,
      endpointData.audioSpeech,
      endpointData.music,
      endpointData.video,
    ].filter((m) => m.length > 0).length;
    const utilityFixed = 3; // batch + files + list models (always available)
    const modelUtility =
      (endpointData.rerank.length > 0 ? 1 : 0) + (endpointData.moderation.length > 0 ? 1 : 0);
    const searchCount = searchProviders.length > 0 ? 1 : 0;
    return chatCount + imageCount + otherMedia + utilityFixed + modelUtility + searchCount;
  }, [endpointData, searchProviders]);

  const loadSettings = async (shouldApplyState: () => boolean = () => true) => {
    try {
      const res = await fetch("/api/settings");
      if (!res.ok || !shouldApplyState()) return;
      const data = await res.json();
      if (data.machineId) {
        setResolvedMachineId(data.machineId);
      }
      setCustomSystemPromptEnabled(!!data.customSystemPromptEnabled);
      savedPromptRef.current = data.customSystemPrompt || "";
      latestPromptRef.current = savedPromptRef.current;
      setCustomSystemPrompt(savedPromptRef.current);
    } catch (error) {
      console.log("Error loading settings:", error);
    }
  };

  useEffect(() => {
    let mounted = true;

    const loadPage = async () => {
      await loadSettings(() => mounted);

      if (!mounted) return;
      setLoading(false);

      runEndpointBackgroundTask("models", fetchModels);
      runEndpointBackgroundTask("search-providers", fetchSearchProviders);
      runEndpointBackgroundTask("network-info", async () => {
        try {
          const res = await fetch("/api/network/info");
          if (res.ok) {
            const data = await res.json();
            if (mounted) {
              if (data.localUrl) setLocalApiUrl(data.localUrl);
              setLanUrls(data.lanUrls ?? []);
            }
          }
        } catch {
          // non-critical
        }
      });
    };

    void loadPage();

    return () => {
      mounted = false;
    };
  }, []);

  const settingsErrorMessage = async (res: Response) => {
    const data = await res.json().catch(() => ({}));
    return extractApiErrorMessage(data, tc("error"));
  };

  const handleCustomSystemPromptEnabledChange = async (value: boolean) => {
    setCustomSystemPromptEnabled(value);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customSystemPromptEnabled: value }),
      });
      if (res.ok) return;
      notify.error(await settingsErrorMessage(res));
    } catch {
      notify.error(tc("error"));
    }
    setCustomSystemPromptEnabled(!value);
  };

  const sendLatestPrompt = async () => {
    const value = latestPromptRef.current;
    if (value === savedPromptRef.current) return;
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customSystemPrompt: value }),
      });
      if (res.ok) {
        savedPromptRef.current = value;
        return;
      }
      // A newer value is queued; let its save decide what the user sees.
      if (latestPromptRef.current !== value) return;
      notify.error(await settingsErrorMessage(res));
    } catch (error) {
      if (latestPromptRef.current !== value) return;
      console.log("Error saving custom system prompt:", error);
      notify.error(tc("error"));
    }
    latestPromptRef.current = savedPromptRef.current;
    setCustomSystemPrompt(savedPromptRef.current);
  };

  const saveCustomSystemPrompt = (value: string) => {
    if (promptTimerRef.current) {
      clearTimeout(promptTimerRef.current);
      promptTimerRef.current = null;
    }
    latestPromptRef.current = value;
    promptChainRef.current = promptChainRef.current.then(sendLatestPrompt);
    return promptChainRef.current;
  };

  const handleCustomSystemPromptChange = (value: string) => {
    setCustomSystemPrompt(value);
    latestPromptRef.current = value;
    if (promptTimerRef.current) clearTimeout(promptTimerRef.current);
    promptTimerRef.current = setTimeout(() => void saveCustomSystemPrompt(value), 600);
  };

  // On unmount, send a save that is still waiting for the debounce (queued after
  // any in-flight save so the newest value lands last).
  useEffect(
    () => () => {
      if (!promptTimerRef.current) return;
      clearTimeout(promptTimerRef.current);
      promptTimerRef.current = null;
      const value = latestPromptRef.current;
      if (value === savedPromptRef.current) return;
      void promptChainRef.current.then(() =>
        fetch("/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ customSystemPrompt: value }),
          keepalive: true,
        }).catch(() => {})
      );
    },
    []
  );

  const displayBaseUrl = useDisplayBaseUrl();
  const displayApiUrl = `${displayBaseUrl}/v1`;
  const publicDisplayApiUrl = isPublicDisplayBaseUrl(displayBaseUrl) ? displayApiUrl : null;

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  const currentEndpoint = displayApiUrl;
  const activeUrls = [
    ...(publicDisplayApiUrl
      ? [{ label: t("tierPublic"), url: publicDisplayApiUrl, key: "active_public" }]
      : []),
    { label: t("activeLocal"), url: localApiUrl, key: "active_local" },
  ].filter(
    (candidate, index, candidates) =>
      candidates.findIndex((other) => other.url === candidate.url) === index
  );

  return (
    <div className="flex flex-col gap-8">
      {/* Guided connection header: the /v1 URL and the test action lead */}
      <div className="flex flex-col gap-2">
        <PageHeader compact title={t("title")} description={t("subtitle")} />
        <div className="flex items-center gap-3 mt-2">
          <code className="text-sm bg-bg-subtle px-3 py-1 rounded-md text-text-main font-mono">
            {displayBaseUrl}/v1
          </code>
          <a href="#test" className="text-sm text-primary font-medium hover:underline">
            {t("testEndpoint")}
          </a>
        </div>
      </div>
      {/* Endpoint Card */}
      <Card>
        <h2 className="ci-heading mb-4" data-size="lg">
          {t("title")}
        </h2>

        {/* Active URLs bar */}
        {activeUrls.length > 0 && (
          <div className="mb-4 rounded-lg border border-primary/20 bg-primary/5 p-3">
            <p className="ci-eyebrow text-primary mb-2" data-size="3xs" data-weight="medium">
              {t("activeEndpoints")}
            </p>
            <div className="flex flex-col gap-1.5">
              {activeUrls.map(({ label, url, key }) => (
                <div key={key} className="flex items-center gap-2 min-w-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-success shrink-0" />
                  <span className="text-xs text-text-muted w-20 shrink-0">{label}</span>
                  <code className="text-xs font-mono text-text-main flex-1 truncate min-w-0">
                    {url}
                  </code>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    onClick={() => void copy(url, key)}
                    className="shrink-0"
                    tone="muted"
                    aria-label={`${tc("copy")} ${label}`}
                    title={url}
                    icon={copied === key ? "check" : "content_copy"}
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Connection rows */}
        <div className="flex flex-col">
          {/* Local Server */}
          <div className="flex items-center gap-3 py-3">
            <Icon name="computer" size={18} className="text-success" />
            <div className="flex-1 min-w-0">
              <div className="flex items-baseline gap-1 flex-wrap">
                <span className="text-sm font-medium">{t("localServer")}</span>
                {resolvedMachineId && (
                  <span className="text-xs text-text-muted">· {resolvedMachineId.slice(0, 8)}</span>
                )}
                {lanUrls.map((url) => (
                  <Button
                    key={url}
                    variant="ghost"
                    size="2xs"
                    onClick={() => void copy(url, `lan_${url}`)}
                    title={t("copyUrlTitle", { url })}
                    aria-label={t("copyUrlTitle", { url })}
                    tone="muted"
                  >
                    <code className="font-mono">{url.replace(/^https?:\/\//, "")}</code>
                    <Icon
                      name={copied === `lan_${url}` ? "check" : "content_copy"}
                      size={10}
                      className="opacity-60"
                    />
                  </Button>
                ))}
              </div>
            </div>
            <Badge variant="outline" shape="pill" tone="success" className="shrink-0">
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-success animate-pulse"
              />
              {t("statusRunning")}
            </Badge>
            <Button
              variant="outline"
              size="sm"
              icon={copied === "endpoint_url" ? "check" : "content_copy"}
              onClick={() => void copy(localApiUrl, "endpoint_url")}
              className="shrink-0"
              tone="muted"
            >
              {copied === "endpoint_url" ? tc("copied") : tc("copy")}
            </Button>
          </div>
        </div>

        {/* Custom System Prompt */}
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium text-sm">{t("customSystemPromptTitle")}</p>
            <p className="text-sm text-text-muted">{t("customSystemPromptDescription")}</p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {customSystemPromptEnabled && (
              <Input
                type="text"
                value={customSystemPrompt}
                onChange={(e) => handleCustomSystemPromptChange(e.target.value)}
                placeholder={t("customSystemPromptPlaceholder")}
                className="w-64"
                size="xs"
              />
            )}
            <Toggle
              checked={customSystemPromptEnabled}
              onChange={handleCustomSystemPromptEnabledChange}
              ariaLabel={t("customSystemPromptTitle")}
              size="sm"
            />
          </div>
        </div>
      </Card>

      <Card>
        <div className="flex items-center justify-between mb-5">
          <div>
            <h2 className="ci-heading" data-size="lg">
              {t("available")}
            </h2>
            {modelsError && !modelsLoading ? (
              <div className="flex items-center gap-3" role="alert">
                <p className="text-sm text-text-muted">
                  {translateOrFallback("modelsLoadFailed", "Could not load the model list.")}
                </p>
                <Button variant="outline" size="sm" onClick={() => void fetchModels()}>
                  {translateOrFallback("retry", "Retry")}
                </Button>
              </div>
            ) : (
              <p className="text-sm text-text-muted">
                {modelsLoading
                  ? translateOrFallback("loadingModels", "Loading available models...")
                  : t("modelsAcrossEndpoints", {
                      models: totalEndpointModelCount,
                      endpoints: availableEndpointCount,
                    })}
              </p>
            )}
          </div>
        </div>

        {/* Core APIs */}
        <div className="mb-5">
          <div className="flex items-center gap-2 mb-3">
            <Icon name="hub" className="text-sm text-primary" />
            <h3 className="ci-eyebrow">{t("categoryCore")}</h3>
            <div className="flex-1 h-px bg-border/50" />
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2">
            <EndpointCard
              icon="chat"
              iconColor="text-info"
              iconBg="bg-info/10"
              title={t("chatCompletions")}
              path="/v1/chat/completions"
              models={endpointData.chat}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="code"
              iconColor="text-chart-3"
              iconBg="bg-chart-3/10"
              title={t("responses")}
              path="/v1/responses"
              models={endpointData.chat}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="text_fields"
              iconColor="text-warning"
              iconBg="bg-warning/10"
              title={t("completionsLegacy")}
              path="/v1/completions"
              models={endpointData.chat}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="psychology"
              iconColor="text-chart-3"
              iconBg="bg-chart-3/10"
              title={t("messagesApi")}
              path="/v1/messages"
              models={null}
              badge="Anthropic"
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
            />
          </div>
        </div>

        {/* Media & Multi-Modal */}
        <div className="mb-5">
          <div className="flex items-center gap-2 mb-3">
            <Icon name="perm_media" className="text-sm text-chart-3" />
            <h3 className="ci-eyebrow">{t("categoryMedia")}</h3>
            <div className="flex-1 h-px bg-border/50" />
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2">
            <EndpointCard
              icon="data_array"
              iconColor="text-success"
              iconBg="bg-success/10"
              title={t("embeddings")}
              path="/v1/embeddings"
              models={endpointData.embeddings}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="image"
              iconColor="text-chart-3"
              iconBg="bg-chart-3/10"
              title={t("imageGeneration")}
              path="/v1/images/generations"
              models={endpointData.images}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="edit_square"
              iconColor="text-chart-3"
              iconBg="bg-chart-3/10"
              title={t("imageEdits")}
              path="/v1/images/edits"
              models={endpointData.images}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="mic"
              iconColor="text-error"
              iconBg="bg-error/10"
              title={t("audioTranscription")}
              path="/v1/audio/transcriptions"
              models={endpointData.audioTranscription}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="record_voice_over"
              iconColor="text-info"
              iconBg="bg-info/10"
              title={t("textToSpeech")}
              path="/v1/audio/speech"
              models={endpointData.audioSpeech}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="music_note"
              iconColor="text-chart-3"
              iconBg="bg-chart-3/10"
              title={t("musicGeneration")}
              path="/v1/music/generations"
              models={endpointData.music}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="videocam"
              iconColor="text-error"
              iconBg="bg-error/10"
              title={t("videoGeneration")}
              path="/v1/videos/generations"
              models={endpointData.video}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
          </div>
        </div>

        {/* Search & Discovery */}
        {searchProviders.length > 0 && (
          <div className="mb-5">
            <div className="flex items-center gap-2 mb-3">
              <Icon name="travel_explore" className="text-sm text-info" />
              <h3 className="ci-eyebrow">{t("categorySearch")}</h3>
              <div className="flex-1 h-px bg-border/50" />
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2">
              <EndpointCard
                icon="search"
                iconColor="text-info"
                iconBg="bg-info/10"
                title={t("webSearch")}
                path="/v1/search"
                models={searchProviders.map((p) => ({
                  id: p.id,
                  owned_by: p.id,
                  type: "search",
                }))}
                copy={copy}
                copied={copied}
                baseUrl={currentEndpoint}
              />
            </div>
          </div>
        )}

        {/* Utility & Management */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            <Icon name="build" className="text-sm text-warning" />
            <h3 className="ci-eyebrow">{t("categoryUtility")}</h3>
            <div className="flex-1 h-px bg-border/50" />
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2">
            <EndpointCard
              icon="sort"
              iconColor="text-warning"
              iconBg="bg-warning/10"
              title={t("rerank")}
              path="/v1/rerank"
              models={endpointData.rerank}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="shield"
              iconColor="text-warning"
              iconBg="bg-warning/10"
              title={t("moderations")}
              path="/v1/moderations"
              models={endpointData.moderation}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
              modelsLoading={modelsLoading}
            />
            <EndpointCard
              icon="view_list"
              iconColor="text-chart-4"
              iconBg="bg-chart-4/10"
              title={t("batchApi")}
              path="/v1/batches"
              models={null}
              badge="OpenAI"
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
            />
            <EndpointCard
              icon="folder"
              iconColor="text-warning"
              iconBg="bg-warning/10"
              title={t("filesApi")}
              path="/v1/files"
              models={null}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
            />
            <EndpointCard
              icon="list"
              iconColor="text-chart-4"
              iconBg="bg-chart-4/10"
              title={t("listModels")}
              path="/v1/models"
              models={allModels}
              modelsLoading={modelsLoading}
              copy={copy}
              copied={copied}
              baseUrl={currentEndpoint}
            />
          </div>

          <VscodeTokenAliasCard className="mt-4" />
        </div>
      </Card>

      {/* Provider Models Popup */}
      {selectedProvider && (
        <ProviderModelsModal
          provider={selectedProvider}
          models={allModels}
          copy={copy}
          copied={copied}
          onClose={() => setSelectedProvider(null)}
        />
      )}
    </div>
  );
}

// -- Sub-component: Provider Models Modal ------------------------------------------

function ProviderModelsModal({
  provider,
  models,
  copy,
  copied,
  onClose,
}: Readonly<{
  provider: EndpointProviderSummary;
  models: EndpointModelSummary[];
  copy: CopyHandler;
  copied?: string | null;
  onClose: () => void;
}>) {
  const t = useTranslations("endpoint");
  const tc = useTranslations("common");
  // Get provider alias for matching models
  // Filter out parent models (models with parent field set) to avoid showing duplicates
  const providerAlias = provider.provider.alias || provider.id;
  const providerModels = useMemo(() => {
    return models.filter(
      (m) => !m.parent && (m.owned_by === providerAlias || m.owned_by === provider.id)
    );
  }, [models, providerAlias, provider.id]);

  const chatModels = providerModels.filter((m) => !m.type);
  const embeddingModels = providerModels.filter((m) => m.type === "embedding");
  const imageModels = providerModels.filter((m) => m.type === "image");

  const renderModelGroup = (title, icon, groupModels) => {
    if (groupModels.length === 0) return null;
    return (
      <div className="mb-4">
        <h4 className="ci-eyebrow mb-2 flex items-center gap-1.5">
          <Icon name={icon} className="text-sm" />
          {title} ({groupModels.length})
        </h4>
        <div className="flex flex-col gap-1">
          {groupModels.map((m) => {
            const copyKey = `modal-${m.id}`;
            return (
              <div
                key={m.id}
                className="flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-surface/60 group"
              >
                <code className="text-sm font-mono flex-1 truncate">{m.id}</code>
                {m.custom && (
                  <Badge size="sm" variant="secondary" shape="pill" tone="accent">
                    {t("custom")}
                  </Badge>
                )}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => copy(m.id, copyKey)}
                  className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
                  tone="muted"
                  title={tc("copy")}
                  aria-label={`${tc("copy")} ${m.id}`}
                  icon={copied === copyKey ? "check" : "content_copy"}
                />
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t("providerModelsTitle", { provider: provider.provider.name })}
    >
      <div className="max-h-[60vh] overflow-y-auto">
        {providerModels.length === 0 ? (
          <p className="text-sm text-text-muted py-4 text-center">{t("noModelsForProvider")}</p>
        ) : (
          <>
            {renderModelGroup(t("chat"), "chat", chatModels)}
            {renderModelGroup(t("embedding"), "data_array", embeddingModels)}
            {renderModelGroup(t("image"), "image", imageModels)}
          </>
        )}
      </div>
    </Modal>
  );
}

// -- Sub-component: Endpoint Section ------------------------------------------

function EndpointCard({
  icon,
  iconColor,
  iconBg,
  title,
  path,
  models,
  copy,
  copied,
  baseUrl,
  badge,
  modelsLoading = false,
}: Readonly<{
  icon: string;
  iconColor: string;
  iconBg: string;
  title: string;
  path: string;
  models: EndpointModelSummary[] | null;
  copy: CopyHandler;
  copied?: string | null;
  baseUrl: string;
  badge?: string;
  modelsLoading?: boolean;
}>) {
  const t = useTranslations("endpoint");
  const copyId = `endpoint_${path}`;
  const fullUrl = `${baseUrl.replace(/\/v1$/, "")}${path}`;

  return (
    <div className="border border-border rounded-lg p-3 hover:bg-surface/30 transition-colors flex flex-col gap-2">
      <div className="flex items-start gap-2.5">
        <div className={`flex items-center justify-center size-8 rounded-lg ${iconBg} shrink-0`}>
          <Icon name={icon} size={16} className={iconColor} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-semibold text-xs leading-tight">{title}</span>
            {badge && (
              <Badge size="sm" variant="outline" shape="pill">
                {badge}
              </Badge>
            )}
          </div>
          <span className="text-xs text-text-muted mt-0.5 block">
            {models === null
              ? "—"
              : modelsLoading
                ? "..."
                : t("modelsCount", { count: models.length })}
          </span>
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        <code className="flex-1 text-3xs font-mono text-text-muted bg-surface/80 px-2 py-1 rounded truncate">
          {path}
        </code>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => void copy(fullUrl, copyId)}
          className="shrink-0"
          tone="muted"
          title={t("copyUrl")}
          aria-label={`${t("copyUrl")}: ${path}`}
          icon={copied === copyId ? "check" : "content_copy"}
        />
      </div>
    </div>
  );
}
