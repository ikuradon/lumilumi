/**
 * The settings page's sender filter ("who may notify") per category: which values to offer
 * (only those the gateway lists in `fromValues`), what a category shows, and the whole map
 * `setFrom` gets when one category changes (a category left out of it means "all"). The page
 * shows it only for a category that is on: "nobody" is the category's checkbox, never a value
 * (a "none" stored by an earlier build reads as the category off, see the SDK's MIGRATION).
 */
import type {
  FromMap,
  FromValue,
  GatewayInfo,
  ManagedSettings,
  PublicCategory,
} from "@nostr-push/sdk/manager/core";

/** The order the values are shown in. */
const ORDER: readonly FromValue[] = ["all", "follows"];

/** The values to offer: those the gateway offers, "all" first. */
export const offeredFrom = (
  gateway: Pick<GatewayInfo, "fromValues"> | null | undefined,
): FromValue[] =>
  ORDER.filter((v) => gateway?.fromValues.includes(v) ?? false);

/** A choice is worth showing only when there is more than "all" to pick. */
export const fromChoice = (offered: FromValue[]): boolean =>
  offered.length > 1 && offered.includes("all");

/** What a category shows: the user's choice, else what the gateway holds, else "all". */
export const fromOf = (
  category: PublicCategory,
  desired: Pick<ManagedSettings, "from"> | null | undefined,
  applied: Pick<ManagedSettings, "from"> | null | undefined,
): FromValue =>
  (desired ? desired.from?.[category] : applied?.from?.[category]) ?? "all";

/**
 * The map `setFrom` gets: the current choices with `category` set to `value`. A stored value
 * the gateway does not offer (`offered`, when given) is left out: the gateway would refuse the
 * whole map, and left out it means "all".
 */
export const fromWith = (
  current: FromMap | undefined,
  category: PublicCategory,
  value: FromValue,
  offered?: readonly FromValue[],
): FromMap => {
  const next: FromMap = {};
  for (const [c, v] of Object.entries(current ?? {}) as [
    PublicCategory,
    FromValue,
  ][]) {
    if (!offered || offered.includes(v)) {
      next[c] = v;
    }
  }
  if (value === "all") {
    delete next[category];
  } else {
    next[category] = value;
  }
  return next;
};

/** Some category uses "people I follow" (the follow list goes to the gateway then). */
export const usesFollows = (
  settings: Pick<ManagedSettings, "from"> | null | undefined,
): boolean =>
  Object.values(settings?.from ?? {}).some((v) => v === "follows");
