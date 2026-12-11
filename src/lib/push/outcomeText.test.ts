import { classifyError, type FailOutcome } from "@nostr-push/sdk/manager/core";
import { NostrPushError } from "@nostr-push/sdk";
import { describe, expect, it } from "vitest";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";
import { outcomeText } from "./outcomeText";

const fail = (
  reason: FailOutcome["reason"],
  extra: Partial<FailOutcome> = {},
): FailOutcome => ({ ok: false, reason, action: "none", ...extra });

const lookup = (dict: unknown, key: string): unknown =>
  key
    .split(".")
    .reduce<unknown>(
      (o, k) => (o as Record<string, unknown> | undefined)?.[k],
      dict,
    );

const cases: [FailOutcome, string][] = [
  [fail("unsupported", { detail: "browser" }), "push.unsupported"],
  [fail("unsupported", { detail: "installRequired" }), "push.installRequired"],
  [fail("gatewayUnsupported"), "push.error.unsupportedGateway"],
  [fail("needsUserGesture", { detail: "gatewayLoaded" }), "push.error.tapAgain"],
  [fail("permissionDenied"), "push.error.permission"],
  [fail("noAccount"), "push.loginRequired"],
  [fail("accountMismatch"), "push.error.account"],
  [fail("signerUnavailable", { detail: "readOnlySigner" }), "push.error.readOnlySigner"],
  [fail("signerUnavailable"), "push.error.signer"],
  [fail("signerUnavailable", { detail: "noNip44" }), "push.error.noNip44"],
  [fail("refused", { detail: "notOptedIn" }), "push.privateMutes.notOptedIn"],
  [fail("refused", { detail: "tooLarge" }), "push.privateMutes.tooLarge"],
  [fail("needsRepair", { detail: "noRecord" }), "push.attention"],
  [fail("cancelled"), "push.error.cancelled"],
  [fail("cancelled", { detail: "staleConsent" }), "push.error.staleConsent"],
  [fail("cancelled", { detail: "gatewayChanged" }), "push.error.stale"],
  [fail("retryLater", { detail: "network" }), "push.error.retryLater"],
  [classifyError(new NostrPushError(503, { error: "capacity" })), "push.error.full"],
  [classifyError(new NostrPushError(502, { error: "bad gateway" })), "push.error.retryLater"],
  [classifyError(new NostrPushError(503, { error: "bridge_unavailable" })), "push.error.retryLater"],
  [classifyError(new NostrPushError(503, undefined)), "push.error.retryLater"],
  [fail("refused", { detail: "gatewayInUse" }), "push.gateway.inUse"],
  [fail("refused", { detail: "notEnabled" }), "push.error.notEnabled"],
  [fail("refused", { detail: "invalidGateway" }), "push.error.invalidGateway"],
  [fail("refused", { detail: "notAGateway" }), "push.error.notAGateway"],
  [classifyError(new NostrPushError(429, { error: "limit" })), "push.error.limit"],
  [fail("failed", { detail: "pushService" }), "push.error.generic"],
];

describe("outcomeText", () => {
  it.each(cases)("%o → %s", (o, key) => {
    expect(outcomeText(o).key).toBe(key);
  });

  it("every key exists in both locales", () => {
    for (const [o] of cases) {
      const { key } = outcomeText(o);
      expect(typeof lookup(en, key), `en ${key}`).toBe("string");
      expect(typeof lookup(ja, key), `ja ${key}`).toBe("string");
    }
  });

  it("a gateway refusal shows its status and NIP code only", () => {
    const o = classifyError(new NostrPushError(403, { error: "forbidden", message: "secret text" } as never));
    expect(outcomeText(o)).toEqual({
      key: "push.error.gateway",
      params: { status: "403", code: o.gateway?.code ?? "" },
    });
    expect(JSON.stringify(outcomeText(o))).not.toContain("secret");
  });

  it("an unexpected failure shows the log-safe summary, never the cause", () => {
    const o = fail("failed", {
      detail: "serviceWorker",
      cause: new Error("private message"),
    });
    expect(outcomeText(o)).toEqual({
      key: "push.error.generic",
      params: { message: "failed serviceWorker" },
    });
  });
});
