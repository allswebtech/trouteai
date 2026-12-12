/** Compatibility entry point; model authority and response identity are engine contracts. */
export {
  checkResolvedModelPermission,
  hasApiKeyModelRestrictions,
  isLocalModelPolicyResponse,
  markLocalModelPolicyResponse,
  type ModelAccessMetadata,
  type ResolvedModelPermission,
} from "@trouteai/open-sse/services/resolvedModelAccess.ts";
