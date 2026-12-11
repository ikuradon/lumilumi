/**
 * i18n key (and parameters) for a failed push manager operation on the settings screen.
 * Only SDK codes and NIP error codes reach the text, never gateway or signer free text.
 */
import { type FailOutcome, safeSummary } from "@nostr-push/sdk/manager/core";

export interface OutcomeText {
  key: string;
  params?: Record<string, string>;
}

export const outcomeText = (o: FailOutcome): OutcomeText => {
  switch (o.reason) {
    case "unsupported":
      return {
        key:
          o.detail === "installRequired"
            ? "push.installRequired"
            : "push.unsupported",
      };
    case "gatewayUnsupported":
      return { key: "push.error.unsupportedGateway" };
    case "needsUserGesture":
      return { key: "push.error.tapAgain" };
    case "permissionDenied":
      return { key: "push.error.permission" };
    case "noAccount":
      return { key: "push.loginRequired" };
    case "accountMismatch":
      return { key: "push.error.account" };
    case "signerUnavailable":
      return {
        key:
          o.detail === "readOnlySigner"
            ? "push.error.readOnlySigner"
            : o.detail === "noNip44"
              ? "push.error.noNip44"
              : "push.error.signer",
      };
    case "needsRepair":
      return { key: "push.attention" };
    case "cancelled":
      return {
        key:
          o.detail === "staleConsent"
            ? "push.error.staleConsent"
            : o.detail === "gatewayChanged"
              ? "push.error.stale"
              : "push.error.cancelled",
      };
    case "retryLater":
      // A full gateway (the reference gateway's 503 `capacity`). The SDK keeps only the NIP's
      // codes in `gateway.code`; the gateway's own code is on the cause, compared only.
      return {
        key:
          (o.cause as { code?: unknown } | undefined)?.code === "capacity"
            ? "push.error.full"
            : "push.error.retryLater",
      };
    case "refused":
      if (o.detail === "gatewayInUse") {
        return { key: "push.gateway.inUse" };
      }
      if (o.detail === "notEnabled") {
        return { key: "push.error.notEnabled" };
      }
      if (o.detail === "notOffered") {
        return { key: "push.error.notOffered" };
      }
      if (o.detail === "notOptedIn") {
        return { key: "push.privateMutes.notOptedIn" };
      }
      if (o.detail === "tooLarge") {
        return { key: "push.privateMutes.tooLarge" };
      }
      if (o.detail === "notAGateway") {
        return { key: "push.error.notAGateway" };
      }
      if (o.detail === "invalidGateway" || o.detail === "noGateway") {
        return { key: "push.error.invalidGateway" };
      }
      if (o.action === "deleteStale") {
        return { key: "push.error.limit" };
      }
      if (o.gateway) {
        return {
          key: "push.error.gateway",
          params: {
            status: String(o.gateway.status),
            code: o.gateway.code ?? "",
          },
        };
      }
      break;
    case "failed":
      break;
  }
  return { key: "push.error.generic", params: { message: safeSummary(o) } };
};
