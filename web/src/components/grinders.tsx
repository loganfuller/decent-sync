import type { GrinderSummary } from "@/lib/api";

/** A Grinder's model as lists show it. */
export function grinderName(grinder: Pick<GrinderSummary, "model">): string {
  return grinder.model ?? "Unnamed Grinder";
}

/** The Location a Grinder belongs to, by name. */
export function grinderLocationText(grinder: GrinderSummary): string {
  return grinder.location?.name ?? "No Location";
}

