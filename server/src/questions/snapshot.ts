import { HttpException } from "@nestjs/common";
import type { InProcessTools } from "../mcp/in-process-tools.js";
import { zonedTime } from "../mcp/times.js";
import { BUILT_IN_ASSISTANT } from "../mcp/token-verifier.js";

// The snapshot a Question is put to the model with (ADR-0039): the asking
// Machine and its Location as they stand when it is asked, ahead of the
// Question's text, so a simple Question needs no tool call. Every part is
// read through the tools the model itself reads through, as the built-in
// assistant, so each is in the units and words the primer and the tools'
// descriptions give it, kept within its budget, and holds no account's
// personal information. Reading it counts as none of the Question's tool
// calls, and nothing of it is stored.

/** How many of the Machine's latest Shots a snapshot lists. */
export const SNAPSHOT_SHOTS = 10;

/** What a snapshot is built for. */
export interface SnapshotOf {
  machineId: string;
  /** The Location the Machine is at. */
  location: { id: string; name: string; timeZone: string };
  /** When the Question was asked, by PostgreSQL's clock. */
  askedAt: Date;
  language: string;
  barista: string | null;
  /** The id of the Shot in the Skin's graph, as it gave it. */
  shotId: string | null;
}

/**
 * The snapshot, as the JSON the model reads: who asks and in which language,
 * the Location with its local time, the Machine with its state, whether it
 * is online and its last Shot, its Workflow, its Loaded Recipe with that
 * Recipe's Reference Shot, its latest Shots as find_shots lists them, the
 * Location's Bean Batches with their Remaining Weight, and the Shot in the
 * graph where the Skin named one. A part that can't be read, as a Shot the
 * server holds none of, says so in its place; only the Machine itself must
 * be read.
 */
export async function snapshotOf(tools: InProcessTools, of: SnapshotOf, signal: AbortSignal): Promise<Record<string, unknown>> {
  const read = (tool: string, input: Record<string, unknown>) => tools.call(tool, input, BUILT_IN_ASSISTANT, signal) as Promise<Record<string, unknown>>;
  const part = (tool: string, input: Record<string, unknown>) => read(tool, input).catch((error: unknown): Record<string, unknown> => ({ unavailable: reasonOf(error) }));

  const [read_, shots, batches, shotInGraph] = await Promise.all([
    read("get_machine", { machineId: of.machineId }),
    part("find_shots", { machineId: of.machineId, limit: SNAPSHOT_SHOTS }),
    part("list_location_batches", { locationId: of.location.id }),
    of.shotId === null ? undefined : part("get_shot", { id: of.shotId }),
  ]);
  const machine = object(read_.machine);
  const loaded = object(machine.loadedRecipe);
  const recipeId = loaded.unloadedAt === null ? object(loaded.recipe).id : undefined;
  // The Recipe as get_library_item reads one, its Reference Shot with it; or why it could not be read.
  const item = typeof recipeId === "string" ? await part("get_library_item", { kind: "recipe", id: recipeId }) : null;
  const loadedRecipe = item && (item.recipe ?? item);

  const { id, name, model, online, lastSeenAt, machineState, lastShot } = machine;
  return {
    askedAt: zonedTime(of.askedAt, of.location.timeZone),
    language: of.language,
    barista: of.barista,
    location: { ...of.location, localTime: zonedTime(of.askedAt, of.location.timeZone) },
    machine: { id, name, model, online, lastSeenAt, machineState, lastShot },
    workflow: read_.workflow ?? null,
    loadedRecipe,
    latestShots: listOf(shots, "shots"),
    beanBatches: listOf(batches, "beanBatches"),
    ...(shotInGraph !== undefined && { shotInGraph }),
  };
}

/** A page's list with whether more follow, or why it could not be read. */
function listOf(page: Record<string, unknown>, key: string): unknown {
  return Array.isArray(page[key]) ? { [key]: page[key], more: page.more === true, ...(typeof page.cut === "string" && { cut: page.cut }) } : page;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** Why a tool refused a call, as it would tell an assistant app; nothing of an error that is not a refusal. */
export function reasonOf(error: unknown): string {
  if (!(error instanceof HttpException)) return "It could not be read.";
  const response = error.getResponse();
  const message = typeof response === "object" && response !== null ? (response as { message?: unknown }).message : response;
  return Array.isArray(message) ? message.join("; ") : typeof message === "string" ? message : error.message;
}
