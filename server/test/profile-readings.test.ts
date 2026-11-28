import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type MappedProfile,
  PROFILE_SAVE_WINDOW_MS,
  type ProfileIntakeStep,
  type ProfileStanding,
  type Standings,
  planProfileIntake,
  readReportedProfiles,
} from "../src/library/profile-intake.js";

// Reading a tablet's report as ADR-0038 has it (#737), through the pure
// module's interface, against Decaid's profile list as recorded before and
// after each thing a barista does to a profile in Streamline
// (fixtures/decaid/streamline-profiles-*): a Save, a Save As New, a
// Duplicate and its edit, a Reset, a save over a bundled Profile, a hide and
// a delete, on Decaid v0.9.3 with the oldest supported Streamline and the
// latest. Each step's `before` is what the tablet's map held, and its
// `after` what the next report holds; the list between the two calls of one
// save or Reset, which a report can catch, is the `before` with the first
// call's record as Decaid answered it.

type DecaidRecord = Record<string, unknown> & { id: string; parentId: string | null; visibility: string; isDefault: boolean; createdAt: string; updatedAt: string };
interface Exchange {
  request: { method: string; path: string };
  response: { status: number; body: unknown };
}
interface Recording {
  decaid: string;
  streamline: string;
  profiles: Record<string, unknown>;
  steps: Record<string, { before: DecaidRecord[]; exchanges: Exchange[]; after: DecaidRecord[] }>;
}

const RECORDINGS = ["v0.2.31", "v0.2.34"].map((version) => {
  const file = new URL(`./fixtures/decaid/streamline-profiles-${version}/profile-saves.json`, import.meta.url);
  return JSON.parse(readFileSync(file, "utf8")) as Recording;
});

/** A list as recorded, each record's profile whole again. */
const whole = (recording: Recording, list: readonly DecaidRecord[]): DecaidRecord[] => list.map((record) => ({ ...record, profile: recording.profiles[record.id] }));

/** A recorded time, which Decaid wrote in the container's UTC, as the plugin places one. */
const utc = (time: string) => new Date(`${time}Z`).toISOString();

const report = (list: readonly DecaidRecord[]) => readReportedProfiles(list, list.map((record) => utc(record.updatedAt)));

/** The tablet's map after a report of the list. */
const mapOf = (list: readonly DecaidRecord[]): MappedProfile[] =>
  report(list).map((profile) => ({ profileId: profile.id, updatedAt: profile.updatedAt, visible: profile.visible, deleted: profile.deleted, record: profile.record }));

/** The tablet joined its Location long before anything recorded. */
const JOINED = new Date("2026-01-01T00:00:00.000Z");

const profile = (currentVersionId: string, fields: Partial<ProfileStanding> = {}): ProfileStanding => ({
  currentVersionId,
  currentSince: null,
  bundled: false,
  archived: false,
  versions: 1,
  startedFromId: null,
  ...fields,
});

/** Standings from Profiles by name, each with its versions: the first of `versions` joined from the reporting tablet unless `elsewhere`. */
function standings(profiles: Record<string, { standing: ProfileStanding; versions: readonly string[]; elsewhere?: boolean }>): Standings {
  return {
    profiles: new Map(Object.entries(profiles).map(([id, each]) => [id, { ...each.standing, versions: each.versions.length }])),
    versions: new Map(Object.entries(profiles).flatMap(([id, each]) => each.versions.map((version) => [version, { profileId: id, joinedHere: !each.elsewhere }] as const))),
  };
}

/** What a report is read as: each step that does something at the Location or to a Profile, in a line. */
function read(before: readonly DecaidRecord[], after: readonly DecaidRecord[], library: readonly string[], known: Standings): string[] {
  const steps = planProfileIntake(report(after), mapOf(before), new Set(library), new Map(), JOINED, new Set(after.map((record) => record.id)), known);
  return steps.flatMap((step: ProfileIntakeStep): string[] => {
    if (step.kind === "save") return [`save ${step.version} over ${step.from} in ${step.profileId}: ${step.current ? "current" : "never current"}${step.fold ? `, folding ${step.fold}` : ""}`];
    if (step.kind === "return") return [`return ${step.profileId} to ${step.version}`];
    if (step.kind === "add") return [`add ${step.profile.id}: ${step.versionOf ? `version of ${step.versionOf}` : step.separate ? "separate" : "new"}`];
    if (step.kind === "delete") return [`gone ${step.profileId}${step.returned ? "" : ": hides"}`];
    if (step.kind === "update") return step.shown === undefined ? [] : [`${step.shown ? "shows" : "hides"} ${step.profileId}`];
    if (step.kind === "map") return step.shown || step.decide !== undefined ? [`maps ${step.profileId}: ${step.shown ? "shows" : `decides ${step.decide ? "shown" : "hidden"}`}`] : [];
    return [];
  });
}

/** The one record a step's list gained. */
function gained(step: { before: DecaidRecord[]; after: DecaidRecord[] }): DecaidRecord {
  const had = new Set(step.before.map((record) => record.id));
  const [added, ...more] = step.after.filter((record) => !had.has(record.id));
  if (!added || more.length > 0) throw new Error("Expected one new record");
  return added;
}

/** The list a report holds that catches a step between its two calls: the list before, with the first call's record as it was after. */
function between(before: readonly DecaidRecord[], after: readonly DecaidRecord[], firstCall: string): DecaidRecord[] {
  const changed = after.find((record) => record.id === firstCall)!;
  return before.some((record) => record.id === firstCall) ? before.map((record) => (record.id === firstCall ? changed : record)) : [...before, changed];
}

describe.each(RECORDINGS)("reading a tablet's report of what Streamline $streamline did on Decaid $decaid", (recording) => {
  const step = (name: string) => {
    const recorded = recording.steps[name]!;
    return { ...recorded, before: whole(recording, recorded.before), after: whole(recording, recorded.after) };
  };
  const ids = (list: readonly DecaidRecord[]) => list.map((record) => record.id);
  const bundled = step("saveOverBundled").before.find((record) => record.isDefault)!.id;
  const first = gained(step("saveOverBundled")).id;
  const second = gained(step("save")).id;
  const third = gained(step("saveAgain")).id;
  const copy = gained(step("saveAsNew")).id;
  const stock = { standing: profile(bundled, { bundled: true }), versions: [bundled] };

  it("is recorded on the versions named, with the calls Streamline makes", () => {
    expect(recording.decaid).toMatch(/^0\.9\.3\+/);
    const calls = (name: string) => recording.steps[name]!.exchanges.filter((each) => each.request.method !== "GET").map((each) => `${each.request.method} ${each.request.path.replace(/profile%3A[0-9a-f]+/, ":id")}`);
    expect(calls("save")).toEqual(["POST /profiles", "PUT /profiles/:id/visibility"]);
    expect(calls("saveAsNew")).toEqual(["POST /profiles"]);
    expect(calls("saveOverBundled")).toEqual(["POST /profiles"]);
    expect(calls("duplicate")).toEqual([]);
    expect(calls("duplicateEdited")).toEqual(["POST /profiles"]);
    expect(calls("reset")).toEqual(["DELETE /profiles/:id", "PUT /profiles/:id/visibility"]);
  });

  it("holds every Save well inside the window: the record it was saved from is hidden within a few tens of ms of the new one's creation", () => {
    for (const name of ["save", "saveAgain"]) {
      const { after } = step(name);
      const made = gained(step(name));
      const hidden = after.find((record) => record.id === made.parentId)!;
      expect(hidden.visibility).toBe("hidden");
      const apart = Date.parse(utc(hidden.updatedAt)) - Date.parse(utc(made.createdAt));
      expect(apart).toBeGreaterThanOrEqual(0);
      expect(apart * 50).toBeLessThan(PROFILE_SAVE_WINDOW_MS);
    }
  });

  it("reads a save over a bundled Profile as a separate Profile, with the bundled one left as it is", () => {
    const { before, after } = step("saveOverBundled");
    expect(read(before, after, ids(before), standings({ stock }))).toEqual([`add ${first}: separate`]);
  });

  it("reads a Save as a new version, current everywhere, and its hide as no hide of the Profile", () => {
    const { before, after } = step("save");
    const known = standings({ stock, mine: { standing: profile(first, { startedFromId: "stock" }), versions: [first] } });
    expect(read(before, after, ids(before), known)).toEqual([`add ${second}: version of mine`, `save ${second} over ${first} in mine: current`]);
    const again = step("saveAgain");
    const then = standings({ stock, mine: { standing: profile(second, { currentSince: new Date(utc(gained(step("save")).createdAt)) }), versions: [second, first] } });
    expect(read(again.before, again.after, ids(again.before), then)).toEqual([`add ${third}: version of mine`, `save ${third} over ${second} in mine: current`]);
  });

  it("reads two Saves in one report as two versions in turn, each current, the first hidden by the second", () => {
    const { before } = step("save");
    const { after } = step("saveAgain");
    const known = standings({ stock, mine: { standing: profile(first, { startedFromId: "stock" }), versions: [first] } });
    expect(read(before, after, ids(before), known)).toEqual([
      `add ${second}: version of mine`,
      `add ${third}: version of mine`,
      `save ${second} over ${first} in mine: current`,
      `save ${third} over ${second} in mine: current`,
    ]);
    // Saved over a version another had taken the place of, both are versions that were never current.
    const newer = "profile:11111111111111111111";
    const crossed = standings({ stock, mine: { standing: profile(newer, { currentSince: new Date(Date.parse(utc(gained(step("saveAgain")).createdAt)) + 60_000) }), versions: [newer, first] } });
    expect(read(before, after, ids(before), crossed)).toEqual([
      `add ${second}: version of mine`,
      `add ${third}: version of mine`,
      `save ${second} over ${first} in mine: never current`,
      `save ${third} over ${second} in mine: never current`,
    ]);
    // Another version became current between the two: each is judged by its own time, so the second is current.
    const firstMade = Date.parse(utc(gained(step("save")).createdAt));
    const secondMade = Date.parse(utc(gained(step("saveAgain")).createdAt));
    const midway = standings({ stock, mine: { standing: profile(newer, { currentSince: new Date((firstMade + secondMade) / 2) }), versions: [newer, first] } });
    expect(read(before, after, ids(before), midway)).toEqual([
      `add ${second}: version of mine`,
      `add ${third}: version of mine`,
      `save ${second} over ${first} in mine: never current`,
      `save ${third} over ${second} in mine: current`,
    ]);
  });

  it("reads a Save whose hide arrives in a later report as a separate Profile first, then folds that Profile into the one it was saved from", () => {
    const { before, after } = step("save");
    const caught = between(before, after, second);
    const known = { stock, mine: { standing: profile(first), versions: [first] } };
    expect(read(before, caught, ids(before), standings(known))).toEqual([`add ${second}: separate`]);
    const taken = standings({ ...known, own: { standing: profile(second, { startedFromId: "mine" }), versions: [second] } });
    expect(read(caught, after, ids(caught), taken)).toEqual([`save ${second} over ${first} in mine: current, folding own`]);
  });

  it("leaves such a Profile separate, and hides the one it was saved from, where another tablet made it or it has gained a version", () => {
    const { before, after } = step("save");
    const caught = between(before, after, second);
    const known = { stock, mine: { standing: profile(first), versions: [first] } };
    const elsewhere = standings({ ...known, own: { standing: profile(second, { startedFromId: "mine" }), versions: [second], elsewhere: true } });
    expect(read(caught, after, ids(caught), elsewhere)).toEqual([`hides ${first}`]);
    const grown = standings({ ...known, own: { standing: profile(second, { startedFromId: "mine" }), versions: [second, "profile:00000000000000000000"] } });
    expect(read(caught, after, ids(caught), grown)).toEqual([`hides ${first}`]);
  });

  it("reads a Save As New, and a Duplicate once edited, as a separate Profile, and a Duplicate alone as nothing", () => {
    const known = standings({ stock, mine: { standing: profile(third), versions: [third, second, first] } });
    const asNew = step("saveAsNew");
    expect(read(asNew.before, asNew.after, ids(asNew.before), known)).toEqual([`add ${copy}: separate`]);
    const duplicate = step("duplicate");
    expect(read(duplicate.before, duplicate.after, ids(duplicate.before), known)).toEqual([]);
    const edited = step("duplicateEdited");
    expect(read(edited.before, edited.after, ids(edited.before), known)).toEqual([`add ${gained(edited).id}: separate`]);
  });

  it("reads a Reset as a return to the earlier version made visible, and the delete of the current one as no hide of the Profile", () => {
    const { before, after } = step("reset");
    const known = standings({ stock, mine: { standing: profile(third), versions: [third, second, first] } });
    expect(read(before, after, ids(before), known)).toEqual([`return mine to ${second}`]);
  });

  it("reads a Reset whose second call arrives in a later report as the Profile hidden at the Location, then as the return", () => {
    const { before, after } = step("reset");
    const caught = between(before, after, third);
    const known = standings({ stock, mine: { standing: profile(third), versions: [third, second, first] } });
    expect(read(before, caught, ids(before), known)).toEqual([`hides ${third}`]);
    expect(read(caught, after, ids(caught), known)).toEqual([`return mine to ${second}`]);
  });

  it("reads the current version hidden or deleted alone as the Profile hidden at the tablet's Location", () => {
    const hide = step("hide");
    const known = standings({ stock, mine: { standing: profile(second), versions: [third, second, first] }, other: { standing: profile(copy, { startedFromId: "mine" }), versions: [copy] } });
    expect(read(hide.before, hide.after, ids(hide.before), known)).toEqual([`hides ${second}`]);
    const removed = step("delete");
    expect(read(removed.before, removed.after, ids(removed.before), known)).toEqual([`hides ${copy}`]);
  });

  it("hides an earlier version made visible beside a visible current one again: it is no edit, so the tablet is written the Location's state", () => {
    const { before, after } = step("reset");
    // The earlier version shown, as Reset shows it, with the current one left visible.
    const beside = between(before, after, second);
    const known = standings({ stock, mine: { standing: profile(third), versions: [third, second, first] } });
    expect(read(before, beside, ids(before), known)).toEqual([]);
    // Without the Profile's standing the same report shows it, as any Profile made visible is shown.
    expect(read(before, beside, ids(before), standings({ stock }))).toEqual([`shows ${second}`]);
  });

  it("reads a save made before the current version became current as a version that was never current, and one made after as current", () => {
    const { before, after } = step("save");
    const saved = Date.parse(utc(gained(step("save")).createdAt));
    // Another version became current elsewhere, which the tablet, saving over the one it replaced, had not seen.
    const newer = "profile:11111111111111111111";
    const crossed = (currentSince: Date) => standings({ stock, mine: { standing: profile(newer, { currentSince }), versions: [newer, first] } });
    expect(read(before, after, ids(before), crossed(new Date(saved + 60_000)))).toEqual([`add ${second}: version of mine`, `save ${second} over ${first} in mine: never current`]);
    expect(read(before, after, ids(before), crossed(new Date(saved - 60_000)))).toEqual([`add ${second}: version of mine`, `save ${second} over ${first} in mine: current`]);
  });

  it("reads a record saved from one hidden outside the window as a separate Profile, and the hide as the Profile hidden", () => {
    const { before, after } = step("save");
    const late = new Date(Date.parse(utc(gained(step("save")).createdAt)) + PROFILE_SAVE_WINDOW_MS + 1).toISOString().replace("Z", "000");
    const apart = after.map((record) => (record.id === first ? { ...record, updatedAt: late } : record));
    const known = standings({ stock, mine: { standing: profile(first), versions: [first] } });
    expect(read(before, apart, ids(before), known)).toEqual([`hides ${first}`, `add ${second}: separate`]);
  });

  it("reads a Save As New as a separate Profile where the record it was saved from is hidden by the server's write, not by the report", () => {
    const { before, after } = step("saveAsNew");
    const made = gained(step("saveAsNew"));
    // The server hid the original on the tablet a second after the copy was made, and the map holds the write's answer.
    const late = new Date(Date.parse(utc(made.createdAt)) + 1_000).toISOString().replace("Z", "000");
    const hide = (list: readonly DecaidRecord[]) => list.map((record) => (record.id === made.parentId ? { ...record, visibility: "hidden", updatedAt: late } : record));
    const known = standings({ stock, mine: { standing: profile(made.parentId!), versions: [made.parentId!] } });
    expect(read(hide(before), hide(after), ids(before), known)).toEqual([`add ${copy}: separate`]);
  });

  it("reads nothing of an Archived Profile's versions", () => {
    const { before, after } = step("save");
    const known = standings({ stock, mine: { standing: profile(first, { archived: true }), versions: [first] } });
    expect(read(before, after, ids(before), known)).toEqual([`hides ${first}`, `add ${second}: separate`]);
  });
});
