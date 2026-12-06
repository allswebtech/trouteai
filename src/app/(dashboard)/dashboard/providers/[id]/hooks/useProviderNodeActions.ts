// Encapsulates handleUpdateNode and handleUpdateConnection async handlers.
import { useNotificationStore } from "@/store/notificationStore";
import type { ProviderMessageTranslator } from "../providerPageHelpers";

interface UseProviderNodeActionsParams {
  providerId: string;
  fetchConnections: () => Promise<void>;
  selectedConnection: { id: string } | null;
  setProviderNode: (node: any) => void;
  setShowEditNodeModal: (open: boolean) => void;
  setShowEditModal: (open: boolean) => void;
  t: ProviderMessageTranslator;
}

export function useProviderNodeActions({
  providerId,
  fetchConnections,
  selectedConnection,
  setProviderNode,
  setShowEditNodeModal,
  setShowEditModal,
  t,
}: UseProviderNodeActionsParams) {
  const handleUpdateNode = async (formData: any) => {
    try {
      const res = await fetch(`/api/provider-nodes/${providerId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formData),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setProviderNode(data.node);
        await fetchConnections();
        setShowEditNodeModal(false);
        return;
      }
      // A refused save (for example a prefix another provider uses) says why; the dialog stays open.
      const error = data?.error;
      const detail = Array.isArray(error?.details) ? error.details[0]?.message : undefined;
      useNotificationStore
        .getState()
        .error(
          (typeof detail === "string" && detail) ||
            (typeof error === "string" && error) ||
            (typeof error?.message === "string" && error.message) ||
            "Failed to save provider node"
        );
    } catch (error) {
      console.log("Error updating provider node:", error);
      useNotificationStore.getState().error("Failed to save provider node");
    }
  };

  const handleUpdateConnection = async (formData: any) => {
    try {
      const res = await fetch(`/api/providers/${selectedConnection?.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formData),
      });
      if (res.ok) {
        await fetchConnections();
        setShowEditModal(false);
        return null;
      }
      const data = await res.json().catch(() => ({}));
      return data.error?.message || data.error || t("failedSaveConnection");
    } catch (error) {
      console.log("Error updating connection:", error);
      return t("failedSaveConnectionRetry");
    }
  };

  return { handleUpdateNode, handleUpdateConnection };
}
