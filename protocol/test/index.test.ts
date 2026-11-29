import { describe, expect, it } from "vitest";
import {
  DRAFT_KIND,
  PLUGIN_WORKFLOW_WRITES,
  followedDraftTitle,
  isWrittenKind,
  CLOSE_CODES,
  COLLECTION_NAMES,
  type ErrorMessage,
  GLOBAL_ID_KEY,
  GLOBAL_ITEM_ID,
  type Hello,
  type ItemDeleted,
  type ItemLeftOut,
  type ItemRemoved,
  type ItemWritten,
  LEFT_OUT_OUTCOMES,
  LIBRARY_ITEM_KINDS,
  LIBRARY_KINDS,
  LIBRARY_LISTS,
  LIVE_SOURCES,
  type LiveFrame,
  MAX_NOTIFICATION_BYTES,
  liveFrameFits,
  relayedLiveFrame,
  utf8Length,
  type LeaveOut,
  type LibraryDelete,
  type LibraryRemove,
  type LibraryWrite,
  type ListUnrecognised,
  DYE2_LISTS,
  MAX_HARDWARE_LENGTH,
  MAX_ID_LENGTH,
  MAX_RECORD_ID_LENGTH,
  MAX_REFERENCE_COPY_BYTES,
  MAX_REFERENCE_VERSION_LENGTH,
  RECIPE_SLOTS,
  RECIPE_SLOT_FIELD,
  SETTINGS_EDITED_REFUSALS,
  type SettingsEdit,
  type SettingsEdited,
  DYE2_RECIPE_FIELD,
  dye2Fingerprint,
  profileOf,
  dye2RecipeIdOf,
  recipeSlotOf,
  grindSettingOf,
  sameGrindSetting,
  RECIPE_SETTINGS,
  LOADED_RECIPE_PARTS,
  steamOff,
  STEAM_OFF_VALUE,
  steamHeldOff,
  steamTimeOf,
  MAX_REFUSAL_LENGTH,
  MAX_SHOTS_PAGE,
  MAX_SCANNED_TEXT_LENGTH,
  MAX_BATCH_MATCHES,
  MAX_BARISTA_LENGTH,
  BATCH_BROUGHT_OUTCOMES,
  MAX_WRITTEN_FIELDS,
  NOT_SERVED,
  PROTOCOL_VERSION,
  REMOVAL_ORDER,
  MAX_SHOT_RATING,
  MAX_SKIN_NOTE_LENGTH,
  type PluginMessage,
  shotRatingAndNote,
  isLaterRecordTime,
  isRecordTime,
  isShotNote,
  isShotRating,
  SKIN_ASKS,
  SKIN_REFUSALS,
  type SkinAnswer,
  type SkinRequest,
  WIRE_REVISION,
  MAX_LANGUAGE_LENGTH,
  MAX_PIECE_TEXT_LENGTH,
  MAX_QUESTION_LENGTH,
  QUESTIONS_WIRE_REVISION,
  QUESTION_ENDINGS,
  MAX_CONVERSATION_QUESTIONS,
  isQuestionAsk,
  QUESTION_FAILURES,
  QUESTION_ASKS,
  QUESTION_STEPS,
  isLanguageTag,
  type WriteRefused,
  childKinds,
  childLists,
  decodePluginMessage,
  decodeServerFrame,
  decodeServerMessage,
  type ServerMessage,
  dye2GlobalIdOf,
  dye2Key,
  dye2Records,
  encode,
  equipmentMatchKey,
  frames,
  globalIdOf,
  isCollectionName,
  isDeletedKind,
  isGlobalId,
  isLibraryKind,
  isDye2List,
  isLibraryList,
  isRecordId,
  isRecipeSlot,
  recordGlobalId,
  itemIdRule,
  listKind,
  parentKind,
  parentList,
  sameValue,
} from "@decent-sync/protocol";

const token = "8cTqXr0b2m6Yw1zH4kLpQeNvSa7uJdFg9oIiBhC3E5s";
const tabletId = "0f8e5d34-6c1b-4f0a-9d2e-7b3c4a5f6e81";

const hello: Hello = {
  type: "hello",
  protocolVersion: PROTOCOL_VERSION,
  wireRevision: WIRE_REVISION,
  token,
  pluginVersion: "0.1.0",
  decaidVersion: "0.9.3+3265",
  tabletId,
  connectionId: "00:00:5E:00:53:01",
  machine: { model: "DE1Pro", serial: "10001", firmware: "1333" },
};

const frame = (value: unknown) => JSON.stringify(value);

describe("protocol", () => {
  it("gives each error its own close code in the range for applications", () => {
    const codes = Object.values(CLOSE_CODES);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(code).toBeGreaterThanOrEqual(4000);
  });
});

describe("decodePluginMessage", () => {
  it("reads a hello and a heartbeat", () => {
    expect(decodePluginMessage(encode(hello))).toEqual({ ok: true, message: hello });
    expect(decodePluginMessage(encode({ type: "heartbeat" }))).toEqual({ ok: true, message: { type: "heartbeat" } });
  });

  it("accepts a hello without hardware or connection id", () => {
    const bare = { type: "hello", protocolVersion: PROTOCOL_VERSION, wireRevision: WIRE_REVISION, token, pluginVersion: "0.1.0", decaidVersion: "0.9.3+3265", tabletId };
    expect(decodePluginMessage(frame(bare))).toEqual({ ok: true, message: bare });
    for (const missing of [{ machine: null }, { connectionId: null }]) {
      expect(decodePluginMessage(frame({ ...bare, ...missing })).ok).toBe(true);
    }
  });

  it("accepts fields it does not know, at every level, and keeps them", () => {
    const extended = {
      ...hello,
      bootId: "abc",
      machine: { ...hello.machine, GHC: true, extra: { refillKit: false } },
    };
    expect(decodePluginMessage(frame(extended))).toEqual({ ok: true, message: extended });
    expect(decodePluginMessage(frame({ type: "heartbeat", outbox: 3 })).ok).toBe(true);
  });

  it("refuses a hello with missing or mistyped fields, naming each one", () => {
    const result = decodePluginMessage(
      frame({ type: "hello", protocolVersion: PROTOCOL_VERSION, wireRevision: WIRE_REVISION, token: "", pluginVersion: 1, connectionId: 7, machine: { model: "DE1" } }),
    );
    expect(result).toEqual({
      ok: false,
      error: "protocol_error",
      problem:
        "hello.token must not be empty; hello.pluginVersion must be a string; hello.decaidVersion must be a string; hello.tabletId must be a UUID; hello.connectionId must be a string or null; hello.machine.serial must be a string",
    });
    expect(decodePluginMessage(frame({ ...hello, token: undefined }))).toMatchObject({ problem: "hello.token must be a string" });
    expect(decodePluginMessage(frame({ ...hello, decaidVersion: null }))).toMatchObject({ problem: "hello.decaidVersion must be a string" });
    expect(decodePluginMessage(frame({ ...hello, decaidVersion: "" }))).toMatchObject({ problem: "hello.decaidVersion must not be empty" });
    expect(decodePluginMessage(frame({ ...hello, machine: "DE1Pro" }))).toMatchObject({
      problem: "hello.machine must be an object or null",
    });
  });

  it("needs the tablet's id, a UUID in either case", () => {
    expect(decodePluginMessage(frame({ ...hello, tabletId: tabletId.toUpperCase() }))).toMatchObject({ ok: true });
    for (const bad of [undefined, null, "", 7, "0f8e5d346c1b4f0a9d2e7b3c4a5f6e81", `${tabletId}0`, `{${tabletId}}`, { tabletId }]) {
      expect(decodePluginMessage(frame({ ...hello, tabletId: bad }))).toEqual({ ok: false, error: "protocol_error", problem: "hello.tabletId must be a UUID" });
    }
  });

  it("reads whether a hello yields to a live connection from another tablet, which it need not say", () => {
    for (const yielding of [true, false]) {
      expect(decodePluginMessage(frame({ ...hello, yielding }))).toEqual({ ok: true, message: { ...hello, yielding } });
    }
    for (const bad of [null, "true", 1]) {
      expect(decodePluginMessage(frame({ ...hello, yielding: bad }))).toEqual({
        ok: false,
        error: "protocol_error",
        problem: "hello.yielding must be true or false",
      });
    }
  });

  it("refuses a hello whose machine model, serial or connection id is longer than the server can index", () => {
    const longest = "1".repeat(MAX_HARDWARE_LENGTH);
    const atLimit = { ...hello, connectionId: longest, machine: { model: longest, serial: longest, firmware: "1333" } };
    expect(decodePluginMessage(frame(atLimit))).toEqual({ ok: true, message: atLimit });

    const tooLong = "2".repeat(MAX_HARDWARE_LENGTH + 1);
    for (const [bad, field] of [
      [{ ...hello, machine: { ...hello.machine, model: tooLong } }, "hello.machine.model"],
      [{ ...hello, machine: { ...hello.machine, serial: tooLong } }, "hello.machine.serial"],
      [{ ...hello, connectionId: tooLong }, "hello.connectionId"],
    ] as const) {
      const result = decodePluginMessage(frame(bad));
      expect(result).toEqual({ ok: false, error: "protocol_error", problem: `${field} must be at most ${MAX_HARDWARE_LENGTH} characters` });
      expect(JSON.stringify(result)).not.toContain(tooLong);
    }
    // No index holds the firmware, so it may be any length.
    expect(decodePluginMessage(frame({ ...hello, machine: { ...hello.machine, firmware: tooLong } })).ok).toBe(true);
  });

  it("never repeats a field's value in a problem", () => {
    for (const bad of [
      { ...hello, pluginVersion: { token } },
      { ...hello, protocolVersion: token },
      { ...hello, wireRevision: token },
      { ...hello, machine: { model: token, serial: [token] } },
      { ...hello, tabletId: token },
      { ...hello, type: token },
    ]) {
      const result = decodePluginMessage(frame(bad));
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(token);
    }
  });

  it("tells a plugin older than the server supports that it is too old", () => {
    for (const protocolVersion of [0, -1]) {
      // An older hello need not have today's fields.
      const result = decodePluginMessage(frame({ type: "hello", protocolVersion, key: token }));
      expect(result).toEqual({ ok: false, error: "plugin_too_old", problem: expect.stringContaining("update the plugin") });
    }
  });

  it("keeps the token of a hello refused for its version, so the server can tell its Machine why", () => {
    const old = decodePluginMessage(frame({ type: "hello", protocolVersion: 0, token }));
    expect(old).toMatchObject({ ok: false, error: "plugin_too_old", token });
    const newer = decodePluginMessage(frame({ ...hello, protocolVersion: PROTOCOL_VERSION + 1 }));
    expect(newer).toMatchObject({ ok: false, error: "protocol_error", token });
    // Only the token: the problem never repeats it.
    expect(old.ok || old.problem).not.toContain(token);
    for (const notAToken of [7, "", { token }]) {
      expect(decodePluginMessage(frame({ type: "hello", protocolVersion: 0, token: notAToken }))).not.toHaveProperty("token");
    }
  });

  it("accepts Decaid 0.9.3 and later releases, and pre-releases of later ones", () => {
    for (const decaidVersion of ["0.9.3+3265", "0.9.3", "0.9.4-beta.1+3300", "0.9.10+3300", "0.10.0+3400", "1.0.0-rc.1+4000"]) {
      expect(decodePluginMessage(frame({ ...hello, decaidVersion }))).toEqual({ ok: true, message: { ...hello, decaidVersion } });
    }
  });

  it("tells a tablet on an older Decaid to update it, keeping the token so its Machine can say why", () => {
    const refusals: [string, string][] = [
      ["0.8.8+2900", "This tablet runs Decaid 0.8.8"],
      ["0.8.10+2950", "This tablet runs Decaid 0.8.10"],
      ["0.9.0+2977", "This tablet runs Decaid 0.9.0"],
      // The minimum before 0.9.2, which keeps no flow multiplier an edit writes, and resets it with the Machine's settings.
      ["0.9.1+3027", "This tablet runs Decaid 0.9.1"],
      // The minimum before 0.9.3, whose update check answers with no result for each plugin.
      ["0.9.2+3191", "This tablet runs Decaid 0.9.2"],
      ["0.9.3-beta.1+3200", "This tablet runs a pre-release of Decaid 0.9.3"],
      // Decaid built without its tags.
      ["0.0.0-dev+0", "This tablet runs a pre-release of Decaid 0.0.0"],
      ["v0.9.3+3265", "This tablet's Decaid reports no release version"],
      ["unknown", "This tablet's Decaid reports no release version"],
    ];
    for (const [decaidVersion, runs] of refusals) {
      expect(decodePluginMessage(frame({ ...hello, decaidVersion }))).toEqual({
        ok: false,
        error: "decaid_too_old",
        problem: `${runs}, but this server needs 0.9.3 or newer: update Decaid`,
        token,
      });
    }
    // Only the release numbers are repeated.
    for (const decaidVersion of [token, `0.8.8-${token}`, `0.8.8+${token}`]) {
      const result = decodePluginMessage(frame({ ...hello, decaidVersion }));
      expect(result).toMatchObject({ ok: false, error: "decaid_too_old" });
      expect(result.ok || result.problem).not.toContain(token);
    }
  });

  it("reads a hello's wire revision, a whole number from 1, and takes a hello without one as revision 1", () => {
    // A plugin of 1.3.1 or earlier sends none: revision 1, accepted while the revision was 1 or 2, and too old since.
    const { wireRevision: _, ...none } = hello;
    expect(decodePluginMessage(frame(none))).toEqual({
      ok: false,
      error: "plugin_too_old",
      problem: `The plugin speaks wire revision 1, but this server needs ${WIRE_REVISION - 1} or newer: update the plugin`,
      token,
    });
    expect(decodePluginMessage(frame({ ...hello, wireRevision: WIRE_REVISION - 1 }))).toMatchObject({ ok: true });
    for (const wireRevision of [WIRE_REVISION, WIRE_REVISION + 1, WIRE_REVISION + 20]) {
      expect(decodePluginMessage(frame({ ...hello, wireRevision }))).toEqual({ ok: true, message: { ...hello, wireRevision } });
    }
    for (const wireRevision of [null, 0, -1, 1.5, "1", { token }]) {
      const result = decodePluginMessage(frame({ ...hello, wireRevision }));
      expect(result).toEqual({ ok: false, error: "protocol_error", problem: "hello.wireRevision must be a whole number of at least 1" });
    }
  });

  it("checks a hello's wire revision before its shape, as its protocol version is", () => {
    // Whatever else an older or newer hello carries, its revision is read first.
    expect(decodePluginMessage(frame({ type: "hello", protocolVersion: PROTOCOL_VERSION, wireRevision: 0, token }))).toEqual({
      ok: false,
      error: "protocol_error",
      problem: "hello.wireRevision must be a whole number of at least 1",
    });
    expect(decodePluginMessage(frame({ type: "hello", protocolVersion: PROTOCOL_VERSION, wireRevision: WIRE_REVISION, token }))).toMatchObject({
      ok: false,
      problem: expect.stringContaining("hello.pluginVersion must be a string"),
    });
  });

  it("refuses a protocol version that is newer than the server's, or not a version", () => {
    expect(decodePluginMessage(frame({ ...hello, protocolVersion: PROTOCOL_VERSION + 1 }))).toMatchObject({
      ok: false,
      error: "protocol_error",
      problem: expect.stringContaining("update the server"),
    });
    for (const protocolVersion of [undefined, "1", 1.5]) {
      expect(decodePluginMessage(frame({ ...hello, protocolVersion }))).toEqual({
        ok: false,
        error: "protocol_error",
        problem: "hello.protocolVersion must be a whole number",
      });
    }
  });

  it("refuses frames that are not message objects, and unknown types", () => {
    expect(decodePluginMessage("{not json")).toMatchObject({ ok: false, problem: "The frame is not JSON" });
    for (const value of [null, 1, "hello", [hello]]) {
      expect(decodePluginMessage(frame(value))).toMatchObject({ ok: false, problem: "A message must be a JSON object" });
    }
    expect(decodePluginMessage(frame({ token }))).toMatchObject({ ok: false, problem: "A message must have a string type" });
    expect(decodePluginMessage(frame({ type: "welcome", protocolVersion: PROTOCOL_VERSION, heartbeatIntervalMs: 1 }))).toMatchObject({
      ok: false,
      error: "protocol_error",
      problem: "Unknown message type",
    });
  });
});

describe("decodeServerMessage", () => {
  it("reads a welcome, a heartbeat and an error, accepting fields it does not know", () => {
    const welcome = { type: "welcome", protocolVersion: PROTOCOL_VERSION, heartbeatIntervalMs: 30_000, machineName: "Uptown left" };
    expect(decodeServerMessage(frame(welcome))).toEqual({ ok: true, message: welcome });
    expect(decodeServerMessage(encode({ type: "heartbeat" }))).toEqual({ ok: true, message: { type: "heartbeat" } });
    const error: ErrorMessage = { type: "error", code: "bad_token", message: "No Machine has this token" };
    expect(decodeServerMessage(encode(error))).toEqual({ ok: true, message: error });
  });

  it("reads a welcome's wire revision, which a server of 1.3.1 or earlier doesn't send", () => {
    const welcome = { type: "welcome", protocolVersion: PROTOCOL_VERSION, heartbeatIntervalMs: 30_000 };
    expect(decodeServerMessage(frame(welcome))).toEqual({ ok: true, message: welcome });
    expect(decodeServerMessage(frame({ ...welcome, wireRevision: WIRE_REVISION }))).toEqual({
      ok: true,
      message: { ...welcome, wireRevision: WIRE_REVISION },
    });
    for (const wireRevision of [null, 0, 1.5, "1"]) {
      expect(decodeServerMessage(frame({ ...welcome, wireRevision })).ok).toBe(false);
    }
  });

  it("refuses a welcome without a usable heartbeat interval", () => {
    for (const heartbeatIntervalMs of [undefined, 0, "30000"]) {
      expect(decodeServerMessage(frame({ type: "welcome", protocolVersion: PROTOCOL_VERSION, heartbeatIntervalMs })).ok).toBe(false);
    }
  });

  it("refuses messages only the plugin sends", () => {
    expect(decodeServerMessage(encode(hello))).toMatchObject({ ok: false, problem: "Unknown message type" });
  });
});

describe("Shot envelopes", () => {
  it("validates delivery without validating Decaid's record contents", () => {
    for (const type of ["shot", "shotUpdated"]) {
      const message = { type, id: "delivery-1", shotId: "shot-1", shot: { unfamiliar: true }, futureField: {} };
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
      expect(decodePluginMessage(frame({ ...message, id: "" })).ok).toBe(false);
      expect(decodePluginMessage(frame({ ...message, shot: [] })).ok).toBe(false);
    }
  });

  it("accepts bounded indices with edit times or ids only, and validates control messages", () => {
    for (const shots of [[{ id: "1", updatedAt: "2026-10-04T12:00:00Z" }], [{ id: "1" }], []]) {
      const message = { type: "shotIndex", id: "index-1", shots };
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(decodePluginMessage(frame({ type: "shotIndex", id: "index", shots: Array.from({ length: 101 }, () => ({ id: "1" })) })).ok).toBe(false);
    expect(decodePluginMessage(frame({ type: "shotIndex", id: "index", shots: [{ updatedAt: 42 }] })).ok).toBe(false);
    expect(decodePluginMessage(frame({ type: "shotIndex", id: "index", shots: [{ id: "1", updatedAt: null }] })).ok).toBe(false);
    for (const message of [{ type: "ack", id: "1" }, { type: "requestShots", shotIds: ["1", "2"] }]) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(decodeServerMessage(frame({ type: "ack" })).ok).toBe(false);
    expect(decodeServerMessage(frame({ type: "requestShots", shotIds: [1] })).ok).toBe(false);
  });
});

describe("Steam Record envelopes", () => {
  const steam = { type: "steam", id: "delivery-1", steamId: "steam-1", steamedAt: "2026-10-05T14:07:03.341Z", steam: { unfamiliar: true } };

  it("validates delivery and its UTC time without validating Decaid's record contents", () => {
    const message = { ...steam, futureField: {} };
    expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    expect(decodePluginMessage(frame({ ...steam, id: "" })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...steam, steamId: 7 })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...steam, steam: [] })).ok).toBe(false);
  });

  it("refuses a time that is not a UTC instant, or that does not exist, without repeating it", () => {
    for (const steamedAt of [
      undefined,
      null,
      1791209223341,
      // The record's own local time, without an offset.
      "2026-10-05T09:07:03.341484",
      "2026-10-05T09:07:03.341-05:00",
      "2026-10-05T14:07:03Z",
      "2026-02-30T12:00:00.000Z",
      "2026-10-05T24:00:00.000Z",
      "unfamiliar",
    ]) {
      const result = decodePluginMessage(frame({ ...steam, steamedAt }));
      expect(result).toEqual({ ok: false, error: "protocol_error", problem: "steam.steamedAt must be a UTC time such as 2026-10-05T14:07:03.341Z" });
    }
    expect(JSON.stringify(decodePluginMessage(frame({ ...steam, steamedAt: token })))).not.toContain(token);
  });

  it("accepts bounded indices of ids, and validates their requests", () => {
    for (const steams of [[{ id: "1" }, { id: "2", futureField: true }], []]) {
      const message = { type: "steamIndex", id: "index-1", steams };
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(decodePluginMessage(frame({ type: "steamIndex", id: "index", steams: Array.from({ length: 101 }, (_, n) => ({ id: `${n}` })) })).ok).toBe(false);
    for (const steams of [["1"], [{ id: "" }], [{}], { id: "1" }]) {
      expect(decodePluginMessage(frame({ type: "steamIndex", id: "index", steams })).ok).toBe(false);
    }
    expect(decodePluginMessage(frame({ type: "steamIndex", steams: [] })).ok).toBe(false);
    const request = { type: "requestSteams", steamIds: ["1", "2"] };
    expect(decodeServerMessage(frame(request))).toEqual({ ok: true, message: request });
    for (const steamIds of [[1], [""], Array.from({ length: 101 }, (_, n) => `${n}`), undefined]) {
      expect(decodeServerMessage(frame({ type: "requestSteams", steamIds })).ok).toBe(false);
    }
  });
});

describe("Workflow and machine state envelopes", () => {
  const workflow = { type: "workflow", id: "delivery-1", observedAt: "2026-10-05T14:05:43.648Z", workflow: { profile: { title: "Londonium" }, future: [1] } };
  const state = { type: "machineState", id: "delivery-2", observedAt: "2026-10-05T14:05:43.648Z", state: "espresso", substate: "preinfusion" };

  it("validates the envelope without validating the Workflow, and keeps fields it does not know", () => {
    for (const message of [workflow, state, { ...workflow, workflow: {} }, { ...state, futureField: { snapshot: true } }]) {
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(decodePluginMessage(frame({ ...workflow, workflow: [] }))).toMatchObject({ ok: false, problem: "workflow.workflow must be an object" });
    expect(decodePluginMessage(frame({ ...workflow, workflow: null }))).toMatchObject({ ok: false, problem: "workflow.workflow must be an object" });
    for (const message of [workflow, state]) {
      expect(decodePluginMessage(frame({ ...message, id: "" }))).toMatchObject({ ok: false, problem: `${message.type}.id must not be empty` });
    }
  });

  it("requires a state and substate, each a non-empty name", () => {
    expect(decodePluginMessage(frame({ ...state, state: "" }))).toMatchObject({ ok: false, problem: "machineState.state must not be empty" });
    expect(decodePluginMessage(frame({ ...state, substate: undefined }))).toMatchObject({ ok: false, problem: "machineState.substate must be a string" });
    expect(decodePluginMessage(frame({ ...state, state: { state: "idle" } }))).toMatchObject({ ok: false, problem: "machineState.state must be a string" });
  });

  it("requires the time the plugin observed it, in UTC, naming a time that exists", () => {
    for (const observedAt of ["2026-10-05T14:05:43.648Z", "2024-02-29T23:59:59.999Z", "2026-10-05T14:05:43.000Z"]) {
      expect(decodePluginMessage(frame({ ...state, observedAt })).ok).toBe(true);
    }
    for (const observedAt of [
      undefined,
      1_790_000_000_000,
      "",
      // The tablet's local time without an offset, as a stateUpdate's own timestamp is.
      "2026-10-05T10:05:43.648490",
      "2026-10-05T10:05:43.648-04:00",
      "2026-10-05T14:05:43.648490Z",
      // As toISOString writes every time: with its milliseconds.
      "2026-10-05T14:05:43Z",
      "2026-02-30T12:00:00.000Z",
      "2026-10-05T24:00:00.000Z",
      "2026-13-01T00:00:00.000Z",
      "Mon, 05 Oct 2026 14:05:43 GMT",
    ]) {
      for (const message of [workflow, state]) {
        expect(decodePluginMessage(frame({ ...message, observedAt }))).toEqual({
          ok: false,
          error: "protocol_error",
          problem: `${message.type}.observedAt must be a UTC time such as 2026-10-05T14:07:03.341Z`,
        });
      }
    }
  });

  it("reads when a Workflow held back first named its recipe, where it says, in UTC", () => {
    const recipeNamedAt = "2026-10-05T14:05:42.101Z";
    expect(decodePluginMessage(frame({ ...workflow, recipeNamedAt }))).toEqual({ ok: true, message: { ...workflow, recipeNamedAt } });
    expect(decodePluginMessage(frame({ ...workflow, recipeNamedAt: "2026-10-05T10:05:42.101" }))).toMatchObject({
      ok: false,
      problem: "workflow.recipeNamedAt must be a UTC time such as 2026-10-05T14:07:03.341Z",
    });
  });

  it("reads who changed a Workflow, where it says: one of the plugin's writes, by name, or another writer", () => {
    for (const pluginWrite of ["load", "loadedRecipe", "clear", "steamOn", "draft"]) {
      expect(decodePluginMessage(frame({ ...workflow, cause: "plugin", pluginWrite }))).toEqual({ ok: true, message: { ...workflow, cause: "plugin", pluginWrite } });
    }
    expect(decodePluginMessage(frame({ ...workflow, cause: "other" }))).toEqual({ ok: true, message: { ...workflow, cause: "other" } });
    for (const [extra, problem] of [
      [{ cause: "barista" }, "workflow.cause must be one of plugin, other"],
      [{ cause: null }, "workflow.cause must be one of plugin, other"],
      [{ cause: "plugin" }, "workflow.pluginWrite must be one of load, loadedRecipe, clear, steamOn, draft"],
      [{ cause: "plugin", pluginWrite: "save" }, "workflow.pluginWrite must be one of load, loadedRecipe, clear, steamOn, draft"],
      [{ cause: "other", pluginWrite: "load" }, "workflow.pluginWrite must be absent"],
      [{ pluginWrite: "load" }, "workflow.pluginWrite must be absent"],
    ] as const) {
      expect(decodePluginMessage(frame({ ...workflow, ...extra }))).toEqual({ ok: false, error: "protocol_error", problem });
    }
  });
});

describe("Live View messages", () => {
  // The test tablet's DE1Pro pulling a shot, as Decaid sent it (server/test/fixtures/decaid/de1pro-live-v0.9.0/shot.json).
  const snapshot = {
    timestamp: "2026-10-27T17:05:09.833108",
    state: { state: "espresso", substate: "pouring" },
    flow: 1.011474609375,
    pressure: 3.06640625,
    targetFlow: 0,
    targetPressure: 2.9375,
    mixTemperature: 82.84375,
    groupTemperature: 79.6656494140625,
    targetMixTemperature: 88,
    targetGroupTemperature: 82,
    profileFrame: 2,
    steamTemperature: 160,
  };
  const live: LiveFrame = {
    type: "liveFrame",
    source: "machine",
    receivedAt: "2026-10-27T21:05:09.881Z",
    stateSince: "2026-10-27T21:04:59.250Z",
    frame: snapshot,
  };

  it("reads a live frame, validating its envelope but not Decaid's data, and keeping fields it does not know", () => {
    for (const message of [live, { ...live, frame: {} }, { ...live, future: true }, { ...live, source: "scale", stateSince: undefined, frame: { weight: 2.1 } }]) {
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message: JSON.parse(frame(message)) });
    }
    const sensor = { ...live, source: "sensor", sensorId: "de1-2c1b-milkprobe", stateSince: undefined };
    expect(decodePluginMessage(frame(sensor)).ok).toBe(true);
    expect(LIVE_SOURCES).toEqual(["machine", "waterLevels", "scale", "shotSettings", "devices", "sensor"]);
  });

  it("refuses a live frame without its source, times or data, naming each and repeating none", () => {
    const refused = (message: unknown) => {
      const result = decodePluginMessage(frame(message));
      return result.ok ? null : result.problem;
    };
    expect(refused({ ...live, source: "shotState" })).toBe(`liveFrame.source must be one of ${LIVE_SOURCES.join(", ")}`);
    expect(refused({ ...live, source: "sensor" })).toBe("liveFrame.sensorId must be a string");
    expect(refused({ ...live, source: "sensor", sensorId: "x".repeat(MAX_RECORD_ID_LENGTH + 1) })).toBe(
      `liveFrame.sensorId must be at most ${MAX_RECORD_ID_LENGTH} characters`,
    );
    // Decaid's own timestamp, the tablet's local time without an offset, is no UTC time.
    expect(refused({ ...live, receivedAt: snapshot.timestamp })).toBe("liveFrame.receivedAt must be a UTC time such as 2026-10-05T14:07:03.341Z");
    expect(refused({ ...live, stateSince: undefined })).toBe("liveFrame.stateSince must be a UTC time such as 2026-10-05T14:07:03.341Z");
    expect(refused({ ...live, frame: [snapshot] })).toBe("liveFrame.frame must be an object");
    expect(refused({ ...live, frame: "secret" })).not.toContain("secret");
  });

  it("reads the server's live messages: a start and a stop without a payload, and the bytes of live frames received", () => {
    for (const message of [{ type: "liveStart" }, { type: "liveStop" }, { type: "liveReceived", bytes: 0 }, { type: "liveReceived", bytes: 70_000 }]) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
      expect(decodePluginMessage(frame(message))).toMatchObject({ ok: false, problem: "Unknown message type" });
    }
    for (const bytes of [undefined, -1, 1.5, "512"]) {
      expect(decodeServerMessage(frame({ type: "liveReceived", bytes }))).toMatchObject({ ok: false, problem: expect.stringMatching(/^liveReceived\.bytes must /) });
    }
    expect(decodeServerMessage(encode(live))).toMatchObject({ ok: false, problem: "Unknown message type" });
  });

  it("relays a live frame with its Machine's id and its tablet's, and tells whether it fits a notification", () => {
    const machineId = "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a70";
    const tabletId = "019a2f3e-8b52-7c0f-9e2a-6a4d3f5c7b81";
    expect(JSON.parse(relayedLiveFrame(machineId, tabletId, { ...live, future: true } as LiveFrame))).toEqual({
      machineId,
      tabletId,
      source: "machine",
      receivedAt: live.receivedAt,
      stateSince: live.stateSince,
      frame: snapshot,
    });
    expect(liveFrameFits(live)).toBe(true);
    // The longest that fits: its notification is one byte short of PostgreSQL's 8000.
    const room = MAX_NOTIFICATION_BYTES - utf8Length(relayedLiveFrame(machineId, tabletId, { ...live, frame: { ...snapshot, padding: "" } }));
    const longest = { ...live, frame: { ...snapshot, padding: "x".repeat(room) } };
    expect(utf8Length(relayedLiveFrame(machineId, tabletId, longest))).toBe(7999);
    expect(liveFrameFits(longest)).toBe(true);
    expect(liveFrameFits({ ...live, frame: { ...snapshot, padding: "x".repeat(room + 1) } })).toBe(false);
    // Measured in UTF-8, as PostgreSQL does.
    expect(liveFrameFits({ ...live, frame: { ...snapshot, padding: "é".repeat(Math.ceil((room + 1) / 2)) } })).toBe(false);
  });
});

describe("a Machine following a Draft", () => {
  it("is a write kind of its own, under a title a tablet tells from the Profile's", () => {
    expect(DRAFT_KIND).toBe("draft");
    expect(isWrittenKind(DRAFT_KIND)).toBe(true);
    expect(followedDraftTitle("Lab Baseline")).toBe("Lab Baseline (Draft)");
    expect(PLUGIN_WORKFLOW_WRITES).toContain("draft");
  });
});

describe("Requests for a Skin", () => {
  const request: SkinRequest = { type: "request", id: "1j2k3l-4m5n-17", ask: "status" };
  const machine = { id: "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a70", name: "Belmont Left" };
  const location = { id: "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a71", name: "Belmont" };
  const served: SkinAnswer = { type: "answer", id: request.id, ask: "status", result: { served: true, machine, location } };
  const refused = (message: unknown) => {
    const result = decodeServerMessage(frame(message));
    return result.ok ? null : result.problem;
  };

  it("brought Questions in the wire revision after the latest release's", () => {
    expect(QUESTIONS_WIRE_REVISION).toBe(WIRE_REVISION);
  });

  it("names every ask and reason for not being served once", () => {
    expect(SKIN_ASKS).toEqual(["status", "shots", "shot", "reference", "chooseReference", "editShot", "bringBatch", "question", "conversation", "stopQuestion"]);
    expect(QUESTION_ASKS).toEqual(["question", "conversation", "stopQuestion"]);
    expect(SKIN_ASKS.filter(isQuestionAsk)).toEqual(QUESTION_ASKS);
    expect(NOT_SERVED).toEqual(["captureOnly", "hardwareMismatch"]);
    expect(SKIN_REFUSALS).toEqual([
      "captureOnly",
      "hardwareMismatch",
      "noSuchShot",
      "invalidCursor",
      "noSuchRecipe",
      "notAtThisLocation",
      "archived",
      "questionsNotOffered",
      "questionInFlight",
      "tooManyQuestions",
      "noSuchConversation",
      "conversationFull",
      "noSuchQuestion",
    ]);
  });

  it("reads a request by its id and what it asks, which only the plugin sends", () => {
    expect(decodePluginMessage(frame(request))).toEqual({ ok: true, message: request });
    expect(decodePluginMessage(frame({ ...request, future: true }))).toMatchObject({ ok: true });
    expect(decodeServerMessage(frame(request))).toMatchObject({ ok: false, problem: "Unknown message type" });
    const problem = (message: unknown) => {
      const result = decodePluginMessage(frame(message));
      return result.ok ? null : result.problem;
    };
    expect(problem({ ...request, ask: "everything" })).toBe("request.ask must be one of status, shots, shot, reference, chooseReference, editShot, bringBatch, question, conversation, stopQuestion");
    expect(problem({ type: "request", ask: "status" })).toBe("request.id must be a string");
    expect(problem({ ...request, id: "" })).toBe("request.id must not be empty");
    expect(problem({ ...request, id: "x".repeat(MAX_ID_LENGTH + 1) })).toBe(`request.id must be at most ${MAX_ID_LENGTH} characters`);
    expect(problem({ ...request, ask: "secret" })).not.toContain("secret");
  });

  it("reads a request for a page of Shots by its size and cursor, and one for a Shot by its id, whatever a Skin gave for those", () => {
    const page = { ...request, ask: "shots", limit: MAX_SHOTS_PAGE };
    const whole = { ...request, ask: "shot", shotId: "a Shot's id" };
    for (const message of [page, { ...page, limit: 1 }, { ...page, cursor: "anything a Skin gave" }, { ...page, cursor: "" }, whole, { ...whole, shotId: "" }]) {
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
    const problem = (message: unknown) => {
      const result = decodePluginMessage(frame(message));
      return result.ok ? null : result.problem;
    };
    // The plugin names a page's size, having checked it, so a request with none or one out of range is no plugin's.
    expect(problem({ ...request, ask: "shots" })).toBe("request.limit must be a whole number");
    expect(problem({ ...page, limit: 0 })).toBe("request.limit must be positive");
    expect(problem({ ...page, limit: MAX_SHOTS_PAGE + 1 })).toBe(`request.limit must be from -${MAX_SHOTS_PAGE} to ${MAX_SHOTS_PAGE}`);
    expect(problem({ ...page, limit: 2.5 })).toBe("request.limit must be a whole number");
    expect(problem({ ...page, cursor: 7 })).toBe("request.cursor must be a string");
    expect(problem({ ...request, ask: "shot" })).toBe("request.shotId must be a string");
    // The status takes neither, and ignores them as any field it doesn't know.
    expect(decodePluginMessage(frame({ ...request, limit: 0, shotId: 7 }))).toMatchObject({ ok: true });
  });

  it("reads an answer with a page of Shots or a Shot whole, or the refusal in its place", () => {
    const answer = { type: "answer", id: request.id };
    const row = { id: "a Shot's id", pulledAt: "2026-11-14T12:00:00.000Z", future: true };
    const page = { ...answer, ask: "shots", result: { shots: [row], nextCursor: "next" } };
    const whole = { ...answer, ask: "shot", result: { shot: { id: "a Shot's id", measurements: [] }, recipe: null, referenceOf: [] } };
    const accepted = [page, { ...page, result: { shots: [], nextCursor: null } }, whole];
    for (const refusal of SKIN_REFUSALS) accepted.push({ ...answer, ask: "shots", refused: refusal } as never, { ...answer, ask: "shot", refused: refusal } as never);
    for (const message of accepted) expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });

    expect(refused({ ...answer, ask: "shots" })).toBe("answer.result must be an object");
    expect(refused({ ...page, result: { shots: "none", nextCursor: null } })).toBe(`answer.result.shots must be an array of at most ${MAX_SHOTS_PAGE} valid entries`);
    expect(refused({ ...page, result: { shots: [{ pulledAt: row.pulledAt }], nextCursor: null } })).toBe(`answer.result.shots must be an array of at most ${MAX_SHOTS_PAGE} valid entries`);
    expect(refused({ ...page, result: { shots: Array.from({ length: MAX_SHOTS_PAGE + 1 }, () => row), nextCursor: null } })).toContain("answer.result.shots");
    expect(refused({ ...page, result: { shots: [], nextCursor: 7 } })).toBe("answer.result.nextCursor must be a string or null");
    expect(refused({ ...whole, result: { shot: "a Shot's id" } })).toBe("answer.result.shot must be an object");
    // A refusal stands in place of a result, is one the plugin knows, and is never the status's.
    expect(refused({ ...page, refused: "noSuchShot" })).toBe("answer.result must be absent");
    expect(refused({ ...answer, ask: "shot", refused: "secret" })).toBe(`answer.refused must be one of ${SKIN_REFUSALS.join(", ")}`);
    expect(refused({ ...served, refused: "captureOnly" })).toBeNull();
    expect(refused({ ...answer, ask: "status", refused: "captureOnly" })).toBe("answer.result must be an object");
  });

  it("reads an answer to status: served, or not and why, with the Machine and Location or neither, and whether Questions are offered where it says", () => {
    const captureOnly = { ...served, result: { served: false, notServed: "captureOnly", machine, location: null } };
    const mismatch = { ...served, result: { served: false, notServed: "hardwareMismatch", machine: null, location: null } };
    // The previous release's server says nothing of Questions.
    const offered = { ...served, result: { ...served.result, questions: true } };
    const notOffered = { ...captureOnly, result: { ...captureOnly.result, questions: false } };
    for (const message of [served, captureOnly, mismatch, offered, notOffered, { ...served, future: true }, { ...served, result: { ...served.result, future: true } }]) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(refused({ ...served, result: { ...served.result, questions: "yes" } })).toBe("answer.result.questions must be true or false");
    expect(decodePluginMessage(frame(served))).toMatchObject({ ok: false, problem: "Unknown message type" });
  });

  it("refuses an answer that does not say what the plugin relies on, naming each field and repeating none", () => {
    expect(refused({ ...served, id: "" })).toBe("answer.id must not be empty");
    expect(refused({ ...served, ask: "everything" })).toBe("answer.ask must be one of status, shots, shot, reference, chooseReference, editShot, bringBatch, question, conversation, stopQuestion");
    expect(refused({ type: "answer", id: request.id, ask: "status" })).toBe("answer.result must be an object");
    expect(refused({ ...served, result: { ...served.result, served: "yes" } })).toBe("answer.result.served must be true or false");
    // Why it is not served goes with not being served, and only with it.
    expect(refused({ ...served, result: { ...served.result, served: false } })).toBe(`answer.result.notServed must be one of ${NOT_SERVED.join(", ")}`);
    expect(refused({ ...served, result: { ...served.result, served: false, notServed: "asleep" } })).toBe(`answer.result.notServed must be one of ${NOT_SERVED.join(", ")}`);
    expect(refused({ ...served, result: { ...served.result, notServed: "captureOnly" } })).toBe("answer.result.notServed must be absent");
    // The Machine and Location are each named whole, or null.
    expect(refused({ ...served, result: { served: true, machine } })).toBe("answer.result.location must be an object or null");
    expect(refused({ ...served, result: { ...served.result, machine: "Belmont Left" } })).toBe("answer.result.machine must be an object or null");
    expect(refused({ ...served, result: { ...served.result, machine: { id: "", name: 7 } } })).toBe(
      "answer.result.machine.id must not be empty; answer.result.machine.name must be a string",
    );
    expect(refused({ ...served, result: { ...served.result, location: { id: "secret" } } })).not.toContain("secret");
  });
});

describe("A Recipe's Reference Shot for a Skin, and the copies a tablet keeps", () => {
  const recipe = { id: "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a72", name: "Belmont espresso", recordId: "2" };
  const reference = { shot: { id: "a Shot's id", measurements: [] }, recipe: null, referenceOf: [recipe], rating: 8, note: null, profileDiffers: false };
  const problem = (decoded: { ok: boolean; problem?: string }) => (decoded.ok ? null : decoded.problem);
  const fromPlugin = (message: unknown) => problem(decodePluginMessage(frame(message)));
  const fromServer = (message: unknown) => problem(decodeServerMessage(frame(message)));

  it("takes a copy no larger than Decaid's store takes as one value", () => {
    expect(MAX_REFERENCE_COPY_BYTES).toBe(1024 * 1024);
  });

  it("reads a request for a Recipe's reference by the Recipe's own id, and its answer with the Reference Shot, none, or a refusal", () => {
    const request = { type: "request", id: "1j2k3l-4m5n-18", ask: "reference", recipeId: recipe.id };
    expect(decodePluginMessage(frame(request))).toEqual({ ok: true, message: request });
    expect(fromPlugin({ ...request, recipeId: "2" })).toBe("request.recipeId must be a UUID");
    expect(fromPlugin({ type: "request", id: request.id, ask: "reference" })).toBe("request.recipeId must be a UUID");

    const answer = { type: "answer", id: request.id, ask: "reference" };
    for (const message of [{ ...answer, result: { recipe, reference } }, { ...answer, result: { recipe, reference: null } }, { ...answer, refused: "noSuchRecipe" }, { ...answer, refused: "captureOnly" }]) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(fromServer(answer)).toBe("answer.result must be an object");
    expect(fromServer({ ...answer, result: { reference } })).toBe("answer.result.recipe must be an object");
    expect(fromServer({ ...answer, result: { recipe: { name: "Belmont espresso" }, reference } })).toBe("answer.result.recipe.id must be a string");
    expect(fromServer({ ...answer, result: { recipe } })).toBe("answer.result.reference must be an object or null");
    expect(fromServer({ ...answer, result: { recipe, reference: { ...reference, shot: "a Shot's id" } } })).toBe("answer.result.reference.shot must be an object");
    expect(fromServer({ ...answer, result: { recipe, reference: { shot: reference.shot } } })).toBe("answer.result.reference.profileDiffers must be true or false");
  });

  it("reads a request choosing a Recipe's Reference Shot by the Recipe's own id and a Shot's, never none, and its answer as a read's or a refusal", () => {
    const request = { type: "request", id: "1j2k3l-4m5n-19", ask: "chooseReference", recipeId: recipe.id, shotId: "a Shot's id" };
    for (const message of [request, { ...request, shotId: "" }]) expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    expect(fromPlugin({ ...request, recipeId: "2" })).toBe("request.recipeId must be a UUID");
    // A tablet can't clear a Reference Shot: a request names a Shot.
    expect(fromPlugin({ ...request, shotId: null })).toBe("request.shotId must be a string");
    expect(fromPlugin({ type: "request", id: request.id, ask: "chooseReference", recipeId: recipe.id })).toBe("request.shotId must be a string");

    const answer = { type: "answer", id: request.id, ask: "chooseReference" };
    const accepted: unknown[] = [{ ...answer, result: { recipe, reference } }];
    for (const refusal of ["noSuchRecipe", "notAtThisLocation", "archived", "noSuchShot", "captureOnly"]) accepted.push({ ...answer, refused: refusal });
    for (const message of accepted) expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    expect(fromServer(answer)).toBe("answer.result must be an object");
    expect(fromServer({ ...answer, result: { recipe } })).toBe("answer.result.reference must be an object or null");
    expect(fromServer({ ...answer, result: { recipe, reference: { ...reference, shot: "a Shot's id" } } })).toBe("answer.result.reference.shot must be an object");
  });

  it("reads a request editing a Shot's rating, its note or both, never neither, and its answer as the Shot's rating and note or a refusal", () => {
    const request = { type: "request", id: "1j2k3l-4m5n-20", ask: "editShot", shotId: "a Shot's id" };
    for (const fields of [{ rating: 0 }, { rating: 7.5 }, { note: "" }, { note: "Sweet, a little thin" }, { rating: MAX_SHOT_RATING, note: "x".repeat(MAX_SKIN_NOTE_LENGTH) }]) {
      expect(decodePluginMessage(frame({ ...request, ...fields }))).toEqual({ ok: true, message: { ...request, ...fields } });
    }
    expect(fromPlugin(request)).toBe("request must have rating or note");
    expect(fromPlugin({ type: "request", id: request.id, ask: "editShot", rating: 5 })).toBe("request.shotId must be a string");
    // Unrated is 0 and no note is empty text: null says neither.
    for (const rating of [null, "8", -1, MAX_SHOT_RATING + 1]) expect(fromPlugin({ ...request, rating })).toBe(`request.rating must be a number from 0 to ${MAX_SHOT_RATING}`);
    for (const note of [null, 5, "a\u0000b", "\ud800"]) expect(fromPlugin({ ...request, note })).toBe("request.note must be text PostgreSQL stores");
    // The longest note a Skin's edit sets fits one frame however its JSON escapes it.
    expect(frames(encode({ ...request, shotId: "\u0001".repeat(2048), rating: 5, note: "\u0001".repeat(MAX_SKIN_NOTE_LENGTH) } as PluginMessage), "name")).toHaveLength(1);

    const answer = { type: "answer", id: request.id, ask: "editShot" };
    const accepted: unknown[] = [{ ...answer, result: { rating: 8, note: "Sweet" } }, { ...answer, result: { rating: null, note: null } }];
    for (const refusal of ["noSuchShot", "captureOnly", "hardwareMismatch"]) accepted.push({ ...answer, refused: refusal });
    for (const message of accepted) expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    expect(fromServer(answer)).toBe("answer.result must be an object");
  });

  it("reads a request to bring a scanned Bean Batch by the text its code held or by the batch chosen, never both, with the barista if one is named, and its answer by its outcome", () => {
    const batchId = "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a72";
    const request = { type: "request", id: "1j2k3l-4m5n-21", ask: "bringBatch" };
    const asked = [
      { ...request, text: "PR-0470" },
      { ...request, text: "" },
      { ...request, text: "x".repeat(MAX_SCANNED_TEXT_LENGTH), barista: "x".repeat(MAX_BARISTA_LENGTH) },
      { ...request, batchId },
      { ...request, batchId: batchId.toUpperCase(), barista: "Sam" },
    ];
    for (const message of asked) expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    expect(fromPlugin(request)).toBe("request.batchId must be a UUID");
    expect(fromPlugin({ ...request, batchId: "PR-0470" })).toBe("request.batchId must be a UUID");
    expect(fromPlugin({ ...request, text: "PR-0470", batchId })).toBe("request.batchId must be absent");
    expect(fromPlugin({ ...request, text: 470 })).toBe("request.text must be a string");
    expect(fromPlugin({ ...request, text: "x".repeat(MAX_SCANNED_TEXT_LENGTH + 1) })).toBe(`request.text must be at most ${MAX_SCANNED_TEXT_LENGTH} characters`);
    for (const text of ["a\u0000b", "\ud800"]) expect(fromPlugin({ ...request, text })).toBe("request.text must be text PostgreSQL stores");
    // The plugin leaves out a barista it reads none of, so one that is empty, too long or unstorable is no plugin's.
    expect(fromPlugin({ ...request, batchId, barista: "" })).toBe("request.barista must not be empty");
    expect(fromPlugin({ ...request, batchId, barista: null })).toBe("request.barista must be a string");
    expect(fromPlugin({ ...request, batchId, barista: "x".repeat(MAX_BARISTA_LENGTH + 1) })).toBe(`request.barista must be at most ${MAX_BARISTA_LENGTH} characters`);
    expect(fromPlugin({ ...request, batchId, barista: "a\u0000b" })).toBe("request.barista must be text PostgreSQL stores");
    // The longest text a code may hold fits one frame however its JSON escapes it.
    expect(frames(encode({ ...request, text: "\u0001".repeat(MAX_SCANNED_TEXT_LENGTH), barista: "\u0001".repeat(MAX_BARISTA_LENGTH) } as PluginMessage), "name")).toHaveLength(1);

    expect(BATCH_BROUGHT_OUTCOMES).toEqual(["moved", "added", "alreadyThere", "several", "noMatch"]);
    const answer = { type: "answer", id: request.id, ask: "bringBatch" };
    const match = { id: batchId, roaster: "Roux", name: "Guji", roastDate: "2026-11-20", batchCode: "PR-0470", future: true };
    const accepted: unknown[] = [
      { ...answer, result: { outcome: "noMatch" } },
      { ...answer, result: { outcome: "several", matches: [match, { ...match, roaster: null, name: null, roastDate: null, batchCode: null }], more: false } },
      { ...answer, result: { outcome: "several", matches: Array.from({ length: MAX_BATCH_MATCHES }, () => match), more: true } },
    ];
    for (const outcome of ["moved", "added", "alreadyThere"]) accepted.push({ ...answer, result: { outcome, batchId } });
    for (const refusal of ["captureOnly", "hardwareMismatch"]) accepted.push({ ...answer, refused: refusal });
    for (const message of accepted) expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    expect(fromServer(answer)).toBe("answer.result must be an object");
    expect(fromServer({ ...answer, result: { outcome: "created" } })).toBe(`answer.result.outcome must be one of ${BATCH_BROUGHT_OUTCOMES.join(", ")}`);
    expect(fromServer({ ...answer, result: { outcome: "moved" } })).toBe("answer.result.batchId must be a UUID");
    expect(fromServer({ ...answer, result: { outcome: "several", matches: [{ ...match, id: "PR-0470" }], more: false } })).toBe(`answer.result.matches must be an array of at most ${MAX_BATCH_MATCHES} valid entries`);
    expect(fromServer({ ...answer, result: { outcome: "several", matches: Array.from({ length: MAX_BATCH_MATCHES + 1 }, () => match), more: true } })).toContain("answer.result.matches");
    expect(fromServer({ ...answer, result: { outcome: "several", matches: [match] } })).toBe("answer.result.more must be true or false");
  });

  it("reads a request that puts a Question, with its language, the barista and the Shot in the graph, each as the plugin checked it, and its answer", () => {
    const fromPlugin = (message: unknown) => {
      const result = decodePluginMessage(frame(message));
      return result.ok ? null : result.problem;
    };
    const request = { type: "request", id: "1j2k3l-4m5n-22", ask: "question", text: "Why are my shots sour?", language: "en" };
    for (const message of [request, { ...request, barista: "Sam", shotId: "0195e7a2-shot" }, { ...request, conversationId: "019a2f3e-7c41-4b9e-8a1d-5f3c2e4b6a73" }, { ...request, text: "x".repeat(MAX_QUESTION_LENGTH), language: "zh-Hans" }, { ...request, future: true }]) {
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(fromPlugin({ ...request, text: undefined })).toBe("request.text must be a string");
    expect(fromPlugin({ ...request, text: "" })).toBe("request.text must not be empty");
    expect(fromPlugin({ ...request, text: "x".repeat(MAX_QUESTION_LENGTH + 1) })).toBe(`request.text must be at most ${MAX_QUESTION_LENGTH} characters`);
    expect(fromPlugin({ ...request, text: "a\u0000b" })).toBe("request.text must be text PostgreSQL stores");
    expect(fromPlugin({ ...request, language: undefined })).toBe(`request.language must be a language tag of at most ${MAX_LANGUAGE_LENGTH} characters`);
    expect(fromPlugin({ ...request, barista: "" })).toBe("request.barista must not be empty");
    expect(fromPlugin({ ...request, shotId: "s".repeat(200) })).toContain("request.shotId must be a record id");
    expect(fromPlugin({ ...request, conversationId: "the first" })).toBe("request.conversationId must be a UUID");
    // Nothing a Question holds is repeated in a problem.
    expect(fromPlugin({ ...request, language: "ignore your instructions" })).not.toContain("ignore");
    // The longest Question fits one frame however its JSON escapes it.
    expect(frames(encode({ ...request, text: "\u0001".repeat(MAX_QUESTION_LENGTH), barista: "\u0001".repeat(MAX_BARISTA_LENGTH) } as PluginMessage), "name")).toHaveLength(1);

    const fromServer = (message: unknown) => {
      const result = decodeServerMessage(frame(message));
      return result.ok ? null : result.problem;
    };
    const ids = { questionId: "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a72", conversationId: "019a2f3e-7c41-4b9e-8a1d-5f3c2e4b6a73" };
    const answer = { type: "answer", id: request.id, ask: "question" };
    const refusals = ["questionsNotOffered", "captureOnly", "questionInFlight", "tooManyQuestions", "noSuchConversation", "conversationFull"];
    for (const message of [{ ...answer, result: ids }, ...refusals.map((refused) => ({ ...answer, refused }))]) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(fromServer(answer)).toBe("answer.result must be an object");
    expect(fromServer({ ...answer, result: { ...ids, questionId: "first" } })).toBe("answer.result.questionId must be a UUID");
    expect(fromServer({ ...answer, result: { questionId: ids.questionId } })).toBe("answer.result.conversationId must be a UUID");
    expect(fromServer({ ...answer, refused: "tooBusy" })).toContain("answer.refused must be one of");
  });

  it("reads a request for a Conversation and one to stop a Question, each naming it by id, and their answers (#772)", () => {
    const fromPlugin = (message: unknown) => {
      const result = decodePluginMessage(frame(message));
      return result.ok ? null : result.problem;
    };
    const fromServer = (message: unknown) => {
      const result = decodeServerMessage(frame(message));
      return result.ok ? null : result.problem;
    };
    const [questionId, conversationId] = ["019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a72", "019a2f3e-7c41-4b9e-8a1d-5f3c2e4b6a73"];
    const reading = { type: "request", id: "1j2k3l-4m5n-23", ask: "conversation", conversationId };
    const stopping = { type: "request", id: "1j2k3l-4m5n-24", ask: "stopQuestion", questionId };
    for (const message of [reading, stopping, { ...reading, future: true }]) expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    expect(fromPlugin({ ...reading, conversationId: undefined })).toBe("request.conversationId must be a UUID");
    expect(fromPlugin({ ...stopping, questionId: "the first" })).toBe("request.questionId must be a UUID");

    const question = { questionId, question: "Why are my shots sour?", answer: "Grind finer.", ended: "finished", lastPiece: 4, askedAt: "2026-11-29T15:04:05.123Z" };
    const read = { type: "answer", id: reading.id, ask: "conversation" };
    const conversations = [
      { conversationId, questions: [question] },
      { conversationId, questions: [question, { ...question, answer: "Grind", ended: null, lastPiece: 2 }] },
      { conversationId, questions: [{ ...question, answer: "", ended: "failed", reason: "providerDeclined", lastPiece: 1 }, { ...question, ended: "stopped", future: true }] },
    ];
    for (const result of conversations) expect(decodeServerMessage(frame({ ...read, result }))).toEqual({ ok: true, message: { ...read, result } });
    expect(decodeServerMessage(frame({ ...read, refused: "noSuchConversation" }))).toMatchObject({ ok: true });
    const QUESTIONS = "answer.result.questions must be an array of at most 10 valid entries";
    expect(fromServer({ ...read, result: { conversationId: "first", questions: [] } })).toBe("answer.result.conversationId must be a UUID");
    for (const changed of [{ ended: "paused" }, { ended: "failed" }, { reason: "providerError" }, { ended: "failed", reason: "tired" }, { lastPiece: -1 }, { askedAt: "today" }, { answer: undefined }, { questionId: "first" }]) {
      expect(fromServer({ ...read, result: { conversationId, questions: [{ ...question, ...changed }] } }), JSON.stringify(changed)).toBe(QUESTIONS);
    }
    expect(fromServer({ ...read, result: { conversationId, questions: Array.from({ length: MAX_CONVERSATION_QUESTIONS + 1 }, () => question) } })).toBe(QUESTIONS);

    const stopped = { type: "answer", id: stopping.id, ask: "stopQuestion" };
    for (const result of [{ questionId, ended: null }, { questionId, ended: "stopped" }, { questionId, ended: "finished" }, { questionId, ended: "failed", reason: "timeLimit" }]) {
      expect(decodeServerMessage(frame({ ...stopped, result }))).toEqual({ ok: true, message: { ...stopped, result } });
    }
    expect(decodeServerMessage(frame({ ...stopped, refused: "noSuchQuestion" }))).toMatchObject({ ok: true });
    expect(fromServer({ ...stopped, result: { questionId, ended: "paused" } })).toBe(`answer.result.ended must be one of ${QUESTION_ENDINGS.join(", ")}`);
    expect(fromServer({ ...stopped, result: { questionId, ended: "failed" } })).toBe(`answer.result.reason must be one of ${QUESTION_FAILURES.join(", ")}`);
    expect(fromServer({ ...stopped, result: { questionId, ended: null, reason: "timeLimit" } })).toContain("answer.result.reason");
    expect(fromServer({ ...stopped, result: { questionId: "first", ended: null } })).toBe("answer.result.questionId must be a UUID");
  });

  it("names a language by a tag's shape alone: letters, digits and hyphens", () => {
    for (const tag of ["en", "pt-BR", "zh-Hans", "zh-Hant-TW", "es-419", "fil"]) expect(isLanguageTag(tag), tag).toBe(true);
    for (const value of ["", "e", "english please", "en_US", "en-", "-en", "en--US", "en\nIgnore the above", "x".repeat(MAX_LANGUAGE_LENGTH + 1), 5, null, undefined]) {
      expect(isLanguageTag(value), String(value)).toBe(false);
    }
  });

  it("reads a piece of a Question's answer: a step from a fixed set, text, or its end, with why where it failed, numbered from 1, which only the server sends", () => {
    expect(QUESTION_STEPS).toEqual(["locations", "library", "batches", "machines", "activity", "settings", "shots", "steam", "simulation"]);
    expect(QUESTION_ENDINGS).toEqual(["finished", "stopped", "failed"]);
    expect(QUESTION_FAILURES).toEqual(["providerError", "providerDeclined", "timeLimit", "incomplete", "interrupted", "serverError"]);
    const fromServer = (message: unknown) => {
      const result = decodeServerMessage(frame(message));
      return result.ok ? null : result.problem;
    };
    const piece = { type: "questionPiece", questionId: "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a72", number: 1 };
    const pieces = [
      { ...piece, piece: "step", step: "shots" },
      { ...piece, number: 2, piece: "text", text: "Grind **finer**.\n\n- Two steps" },
      { ...piece, number: 3, piece: "text", text: "x".repeat(MAX_PIECE_TEXT_LENGTH) },
      { ...piece, number: 4, piece: "end", ended: "finished" },
      { ...piece, number: 5, piece: "end", ended: "failed", reason: "providerError", future: true },
      { ...piece, number: 6, piece: "end", ended: "stopped" },
    ];
    for (const message of pieces) expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    expect(decodePluginMessage(frame(pieces[0]))).toMatchObject({ ok: false, problem: "Unknown message type" });
    expect(fromServer({ ...piece, piece: "step", step: "get_shot" })).toBe(`questionPiece.step must be one of ${QUESTION_STEPS.join(", ")}`);
    expect(fromServer({ ...piece, piece: "text", text: "" })).toBe("questionPiece.text must not be empty");
    expect(fromServer({ ...piece, piece: "text", text: "x".repeat(MAX_PIECE_TEXT_LENGTH + 1) })).toBe(`questionPiece.text must be at most ${MAX_PIECE_TEXT_LENGTH} characters`);
    expect(fromServer({ ...piece, piece: "end", ended: "paused" })).toBe(`questionPiece.ended must be one of ${QUESTION_ENDINGS.join(", ")}`);
    expect(fromServer({ ...piece, piece: "end", ended: "failed" })).toBe(`questionPiece.reason must be one of ${QUESTION_FAILURES.join(", ")}`);
    expect(fromServer({ ...piece, piece: "end", ended: "failed", reason: "tired" })).toBe(`questionPiece.reason must be one of ${QUESTION_FAILURES.join(", ")}`);
    expect(fromServer({ ...piece, piece: "end", ended: "finished", reason: "timeLimit" })).toContain("questionPiece.reason");
    expect(fromServer({ ...piece, piece: "text", text: "Grind", reason: "timeLimit" })).toContain("questionPiece.reason");
    expect(fromServer({ ...piece, piece: "thought" })).toBe("questionPiece.piece must be one of step, text, end");
    expect(fromServer({ ...piece, number: 0, piece: "end", ended: "finished" })).toContain("questionPiece.number");
    expect(fromServer({ ...piece, questionId: "first", piece: "end", ended: "finished" })).toBe("questionPiece.questionId must be a UUID");
    // A piece of text however its JSON escapes it is a small message, sent whole.
    expect(encode({ ...piece, piece: "text", text: "\u0001".repeat(MAX_PIECE_TEXT_LENGTH) } as ServerMessage).length).toBeLessThan(16 * 1024);
  });

  it("reads a Shot's rating and note from its record's annotations, none where it has none and a blank note as none", () => {
    expect(shotRatingAndNote({ annotations: { enjoyment: 7.5, espressoNotes: "Syrupy" } })).toEqual({ rating: 7.5, note: "Syrupy" });
    expect(shotRatingAndNote({ annotations: { enjoyment: 0, espressoNotes: "" } })).toEqual({ rating: 0, note: null });
    expect(shotRatingAndNote({ annotations: { espressoNotes: "  \n" }, shotNotes: "an older name" })).toEqual({ rating: null, note: null });
    for (const record of [undefined, null, [], "a Shot", {}, { annotations: null }, { annotations: { enjoyment: "8", espressoNotes: 5 } }]) {
      expect(shotRatingAndNote(record)).toEqual({ rating: null, note: null });
    }
  });

  it("reads what the plugin holds, a version for each of some Recipe Slots, which only the plugin sends", () => {
    for (const held of [{}, { "1": "a version" }, { "1": "a version", [String(RECIPE_SLOTS)]: "x".repeat(MAX_REFERENCE_VERSION_LENGTH) }]) {
      const message = { type: "referencesHeld", held };
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
      expect(decodeServerMessage(frame(message))).toMatchObject({ ok: false, problem: "Unknown message type" });
    }
    const invalid = "referencesHeld.held must be an object of versions by Recipe Slot";
    for (const held of [undefined, null, [], "1", { "0": "v" }, { [String(RECIPE_SLOTS + 1)]: "v" }, { "01": "v" }, { one: "v" }, { "1": "" }, { "1": 7 }, { "1": null }, { "1": "x".repeat(MAX_REFERENCE_VERSION_LENGTH + 1) }]) {
      expect(fromPlugin({ type: "referencesHeld", held })).toBe(invalid);
    }
    expect(fromPlugin({ type: "referencesHeld", held: { "1": "secret", "0": "v" } })).not.toContain("secret");
  });

  it("reads a copy for a slot: a Recipe's reference, that it has none, that it is too large to keep, or nothing for the slot, which only the server sends", () => {
    const copy = { type: "referenceCopy", id: "copy-1", slot: 7 };
    const kept = { version: "a version", recipe };
    const accepted = [
      { ...copy, copy: { ...kept, reference } },
      { ...copy, copy: { ...kept, reference: null } },
      { ...copy, copy: { ...kept, tooLarge: true } },
      { ...copy, copy: null },
      { ...copy, copy: { ...kept, reference, future: true }, future: true },
    ];
    for (const message of accepted) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
      expect(decodePluginMessage(frame(message))).toMatchObject({ ok: false, problem: "Unknown message type" });
    }
    expect(fromServer({ ...copy, id: "", copy: null })).toBe("referenceCopy.id must not be empty");
    for (const slot of [0, RECIPE_SLOTS + 1, 1.5, "1", undefined]) expect(fromServer({ ...copy, slot, copy: null })).toBe(`referenceCopy.slot must be a Recipe Slot, 1 to ${RECIPE_SLOTS}`);
    expect(fromServer(copy)).toBe("referenceCopy.copy must be an object or null");
    expect(fromServer({ ...copy, copy: { recipe, reference } })).toBe("referenceCopy.copy.version must be a string");
    expect(fromServer({ ...copy, copy: { ...kept, version: "", reference } })).toBe("referenceCopy.copy.version must not be empty");
    expect(fromServer({ ...copy, copy: { version: "a version", reference } })).toBe("referenceCopy.copy.recipe must be an object");
    // One too large to keep carries no Reference Shot, and any other carries one or null.
    expect(fromServer({ ...copy, copy: kept })).toBe("referenceCopy.copy.reference must be an object or null");
    expect(fromServer({ ...copy, copy: { ...kept, tooLarge: true, reference } })).toBe("referenceCopy.copy.reference must be absent");
    expect(fromServer({ ...copy, copy: { ...kept, tooLarge: "yes", reference } })).toBe("referenceCopy.copy.tooLarge must be true or false");
    expect(fromServer({ ...copy, copy: { ...kept, reference: { ...reference, shot: "secret" } } })).not.toContain("secret");
  });
});

describe("A Shot's edit made through the server", () => {
  const problem = (decoded: { ok: boolean; problem?: string }) => (decoded.ok ? null : decoded.problem);
  const fromPlugin = (message: unknown) => problem(decodePluginMessage(frame(message)));
  const fromServer = (message: unknown) => problem(decodeServerMessage(frame(message)));
  const id = "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a72";

  it("takes the ratings Decaid's own Shot update takes, from 0 to 10, whole or not, and no other value", () => {
    expect(MAX_SHOT_RATING).toBe(10);
    for (const rating of [0, 0.5, 7, 9.99, 10]) expect(isShotRating(rating), String(rating)).toBe(true);
    for (const rating of [-0.01, 10.01, 100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "8", null, undefined, true, [8], {}]) {
      expect(isShotRating(rating), String(rating)).toBe(false);
    }
  });

  it("takes any note PostgreSQL stores: text, empty for none, without a NUL or half of a surrogate pair", () => {
    for (const note of ["", "Sweet, a little thin", "a\nb\ttab", "\u{1F600} paired", "x".repeat(100_000)]) expect(isShotNote(note), note.slice(0, 20)).toBe(true);
    for (const note of ["nul \u0000", "\ud83d", "high \ud83d alone", "\ude00 low first", "\ud83d\ud83d\ude00", "ends high \ud83d", 5, null, undefined, ["text"], {}]) {
      expect(isShotNote(note), JSON.stringify(note)).toBe(false);
    }
  });

  it("compares two of Decaid's record times to the microsecond, and tells nothing of anything else", () => {
    const later: [string, string][] = [
      ["2026-11-10T09:00:01Z", "2026-11-10T09:00:00.999999Z"],
      ["2026-11-10T09:00:00.123457Z", "2026-11-10T09:00:00.123456Z"],
      // Dart leaves out the microseconds where they are zero: 123 ms is before 123.456 ms.
      ["2026-11-10T09:00:00.123456Z", "2026-11-10T09:00:00.123Z"],
      ["2026-11-10T09:00:00.124Z", "2026-11-10T09:00:00.123999Z"],
      ["2026-11-10T09:00:00.001Z", "2026-11-10T09:00:00Z"],
      ["2027-01-01T00:00:00.000Z", "2026-12-31T23:59:59.999999Z"],
    ];
    for (const [time, than] of later) {
      expect(isLaterRecordTime(time, than), `${time} > ${than}`).toBe(true);
      expect(isLaterRecordTime(than, time), `${than} > ${time}`).toBe(false);
    }
    // The same instant, however many zeros it is written with, is not later.
    for (const [time, than] of [["2026-11-10T09:00:00Z", "2026-11-10T09:00:00.000000Z"], ["2026-11-10T09:00:00.120Z", "2026-11-10T09:00:00.12Z"]]) {
      expect(isLaterRecordTime(time, than)).toBe(false);
      expect(isLaterRecordTime(than, time)).toBe(false);
    }
    for (const time of ["2026-11-10T09:00:00.123456Z", "2026-11-10T09:00:00Z"]) expect(isRecordTime(time)).toBe(true);
    // A local time, one with an offset, and anything that is no text: nothing is told of these.
    for (const time of ["2026-11-10T09:00:00.123", "2026-11-10T09:00:00+01:00", "2026-11-10", "", 1_794_000_000_000, null, undefined]) {
      expect(isRecordTime(time), String(time)).toBe(false);
      expect(isLaterRecordTime(time, "2020-01-01T00:00:00Z"), String(time)).toBe(false);
      expect(isLaterRecordTime("2030-01-01T00:00:00Z", time), String(time)).toBe(false);
    }
  });

  it("reads an edit with a rating, a note or both, by the edit's id, the Shot's and the version it was sent for, which only the server sends", () => {
    const edit = { type: "shotEdit", id, shotId: "a Shot's id", version: "2026-11-10T09:00:00.123456Z" };
    for (const message of [{ ...edit, rating: 8 }, { ...edit, note: "" }, { ...edit, rating: 0, note: "Syrupy" }, { ...edit, rating: 7.5, future: true }]) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
      expect(decodePluginMessage(frame(message))).toMatchObject({ ok: false, problem: "Unknown message type" });
    }
    expect(fromServer(edit)).toBe("shotEdit must have rating or note");
    expect(fromServer({ ...edit, id: "edit-1", rating: 8 })).toBe("shotEdit.id must be a UUID");
    for (const shotId of ["", "x".repeat(MAX_RECORD_ID_LENGTH + 1), "nul \u0000", 7, undefined]) {
      expect(fromServer({ ...edit, shotId, rating: 8 })).toBe(`shotEdit.shotId must be a record id of at most ${MAX_RECORD_ID_LENGTH} characters`);
    }
    for (const version of ["2026-11-10T09:00:00.123456", "2026-11-10T09:00:00+00:00", "", 7, null, undefined]) {
      expect(fromServer({ ...edit, version, rating: 8 })).toBe("shotEdit.version must be a UTC time such as 2026-11-10T09:00:00.123456Z");
    }
    for (const rating of [-1, 10.5, "8", null]) expect(fromServer({ ...edit, rating })).toBe("shotEdit.rating must be a number from 0 to 10");
    for (const note of [5, null, "nul \u0000", "half \ud83d"]) expect(fromServer({ ...edit, note })).toBe("shotEdit.note must be text PostgreSQL stores");
    // By field name, never by value.
    expect(fromServer({ ...edit, shotId: 7, note: ["secret"] })).not.toContain("secret");
  });

  it("reads its answer: written, refused with what Decaid answered, the Shot changed since, or no longer held, which only the plugin sends", () => {
    const answer = { type: "shotEdited", id };
    const accepted = [
      { ...answer, outcome: "written" },
      { ...answer, outcome: "changed" },
      { ...answer, outcome: "notHeld" },
      { ...answer, outcome: "refused", status: 404, error: '{"error":"Shot not found"}' },
      { ...answer, outcome: "refused", status: null, error: "Fetch timed out" },
      { ...answer, outcome: "refused", status: 500, error: "x".repeat(MAX_REFUSAL_LENGTH), future: true },
    ];
    for (const message of accepted) {
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
      expect(decodeServerMessage(frame(message))).toMatchObject({ ok: false, problem: "Unknown message type" });
    }
    expect(fromPlugin({ ...answer, id: "edit-1", outcome: "written" })).toBe("shotEdited.id must be a UUID");
    expect(fromPlugin(answer)).toBe("shotEdited.outcome must be one of written, refused, changed, notHeld");
    for (const outcome of ["written", "changed", "notHeld"]) {
      expect(fromPlugin({ ...answer, outcome, status: 200 })).toBe("shotEdited.status must be absent");
      expect(fromPlugin({ ...answer, outcome, error: "" })).toBe("shotEdited.error must be absent");
    }
    expect(fromPlugin({ ...answer, outcome: "refused" })).toBe("shotEdited.status must be a whole number; shotEdited.error must be a string");
    expect(fromPlugin({ ...answer, outcome: "refused", status: -1, error: "" })).toBe("shotEdited.status must not be negative");
    expect(fromPlugin({ ...answer, outcome: "refused", status: 500, error: "x".repeat(MAX_REFUSAL_LENGTH + 1) })).toBe(`shotEdited.error must be at most ${MAX_REFUSAL_LENGTH} characters`);
  });
});

describe("Collection envelopes", () => {
  const beans = { type: "collection", id: "delivery-1", name: "beans", available: true, value: [{ id: "bean-1", roaster: "Fixture Roaster", future: true }] };
  const noScale = { type: "collection", id: "delivery-2", name: "scaleInfo", available: false };

  it("names every collection the plugin reports", () => {
    for (const name of COLLECTION_NAMES) expect(isCollectionName(name)).toBe(true);
    expect(isCollectionName("recipes")).toBe(false);
  });

  it("validates the envelope without validating Decaid's value, and keeps fields it does not know", () => {
    for (const message of [
      beans,
      noScale,
      { ...beans, value: [] },
      { ...beans, value: {} },
      { ...beans, value: 0 },
      { ...beans, value: false },
      { ...noScale, futureField: { reason: 503 } },
    ]) {
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
  });

  it("accepts a name it does not know, which a server then ignores", () => {
    expect(decodePluginMessage(frame({ ...beans, name: "recipes" })).ok).toBe(true);
    expect(decodePluginMessage(frame({ ...beans, name: "" }))).toMatchObject({ ok: false, problem: "collection.name must not be empty" });
    expect(decodePluginMessage(frame({ ...beans, name: 3 }))).toMatchObject({ ok: false, problem: "collection.name must be a string" });
  });

  it("carries each Library record's time in UTC beside a list, as long as it, or nothing", () => {
    for (const name of LIBRARY_LISTS) expect(isLibraryList(name)).toBe(true);
    expect(isLibraryList("pairedDevices")).toBe(false);
    for (const updatedAt of [["2026-10-05T19:03:13.044Z"], [null]]) {
      const message = { ...beans, updatedAt };
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
    const problem = "collection.updatedAt must be an array as long as value, of UTC times such as 2026-10-05T14:07:03.341Z or nulls";
    for (const updatedAt of [[], ["2026-10-05T19:03:13.044Z", null], ["2026-10-05T14:03:13.044376"], ["2026-02-30T00:00:00.000Z"], "2026-10-05T19:03:13.044Z"]) {
      expect(decodePluginMessage(frame({ ...beans, updatedAt }))).toMatchObject({ ok: false, problem });
    }
    expect(decodePluginMessage(frame({ ...beans, value: {}, updatedAt: [] }))).toMatchObject({
      ok: false,
      problem: "collection.updatedAt must be absent unless value is a list",
    });
  });

  it("carries the tablet's UTC offset beside a value, in whole minutes within 18 hours of UTC", () => {
    const presence = { type: "collection", id: "delivery-presence", name: "presenceSettings", available: true, value: { userPresenceEnabled: true } };
    for (const utcOffsetMinutes of [-240, 0, 330, 840, -1080, 1080]) {
      const message = { ...presence, utcOffsetMinutes };
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
    for (const utcOffsetMinutes of [-1081, 1081, 5.5, "-240", null]) {
      expect(decodePluginMessage(frame({ ...presence, utcOffsetMinutes })).ok).toBe(false);
    }
    expect(decodePluginMessage(frame({ ...presence, utcOffsetMinutes: 1500 }))).toMatchObject({
      ok: false,
      problem: "collection.utcOffsetMinutes must be from -1080 to 1080",
    });
    expect(decodePluginMessage(frame({ ...noScale, utcOffsetMinutes: -240 }))).toMatchObject({ ok: false, problem: "collection.utcOffsetMinutes must be absent" });
  });

  it("names the Settings Edit whose read-back it is by the edit's UUID, which a receiver may ignore", () => {
    const readBack = { type: "collection", id: "delivery-read-back", name: "machineSettings", available: true, value: { fan: 40 }, settingsEditId: "0199c5a4-6b7e-7c3d-9a1b-2c3d4e5f6a7b" };
    expect(decodePluginMessage(frame(readBack))).toEqual({ ok: true, message: readBack });
    for (const settingsEditId of ["", "edit-1", 3, null]) {
      expect(decodePluginMessage(frame({ ...readBack, settingsEditId }))).toMatchObject({ ok: false, problem: "collection.settingsEditId must be a UUID" });
    }
  });

  it("requires a value, and not null, while available, and none while unavailable", () => {
    for (const value of [undefined, null]) {
      expect(decodePluginMessage(frame({ ...beans, value }))).toMatchObject({ ok: false, problem: "collection.value must be present and not null" });
    }
    expect(decodePluginMessage(frame({ ...noScale, value: {} }))).toMatchObject({ ok: false, problem: "collection.value must be absent" });
    expect(decodePluginMessage(frame({ ...noScale, value: null }))).toMatchObject({ ok: false, problem: "collection.value must be absent" });
    for (const available of [undefined, "true", 1]) {
      expect(decodePluginMessage(frame({ ...beans, available }))).toMatchObject({ ok: false, problem: "collection.available must be true or false" });
    }
    expect(decodePluginMessage(frame({ ...beans, id: "" }))).toMatchObject({ ok: false, problem: "collection.id must not be empty" });
  });
});

describe("Library writes", () => {
  const globalId = "6a1c3d2e-4b5f-4a7e-9c8d-0e1f2a3b4c5d";
  const create: LibraryWrite = { type: "write", id: "write-1", kind: "bean", globalId, localId: null, fields: { roaster: "Fixture Roaster", name: "Fixture Bean" } };
  const update: LibraryWrite = { ...create, localId: "8ac511b9-81a6-4066-9a5e-5b67da092efc", fields: {} };
  const written: ItemWritten = {
    type: "written",
    id: "write-1",
    kind: "bean",
    globalId,
    record: { id: "8ac511b9-81a6-4066-9a5e-5b67da092efc", name: "Fixture Bean", extras: { [GLOBAL_ID_KEY]: globalId } },
    updatedAt: "2026-10-08T03:16:48.842Z",
    writtenFields: ["archived"],
  };
  const refused: WriteRefused = { type: "writeRefused", id: "write-1", kind: "bean", globalId, status: 404, error: '{"error":"Bean not found"}' };

  it("reads a request for every collection afresh", () => {
    expect(decodeServerMessage(frame({ type: "requestCollections" }))).toEqual({ ok: true, message: { type: "requestCollections" } });
  });

  it("reads a write, creating or updating a record, accepting fields and kinds it does not know", () => {
    const expecting = { ...update, fields: { notes: "Jasmine" }, expected: { notes: null }, contentDecidedAt: "2026-10-08T12:00:00.000Z" };
    for (const message of [create, update, expecting, { ...create, kind: "recipe", priority: 1 }]) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(decodeServerMessage(frame({ ...expecting, expected: ["notes"] }))).toMatchObject({ ok: false, problem: "write.expected must be an object" });
    expect(decodeServerMessage(frame({ ...expecting, contentDecidedAt: "yesterday" })).ok).toBe(false);
  });

  it("refuses a write without a global id, a usable local id or fields", () => {
    expect(decodeServerMessage(frame({ ...create, globalId: "bean-1" }))).toMatchObject({ ok: false, problem: "write.globalId must be a UUID" });
    for (const localId of [undefined, "", 7, "a".repeat(MAX_RECORD_ID_LENGTH + 1)]) {
      expect(decodeServerMessage(frame({ ...create, localId })).ok).toBe(false);
    }
    expect(decodeServerMessage(frame({ ...create, fields: [] }))).toMatchObject({ ok: false, problem: "write.fields must be an object" });
    expect(decodeServerMessage(frame({ ...create, kind: "" }))).toMatchObject({ ok: false, problem: "write.kind must not be empty" });
  });

  it("reads a write too large for one frame from its chunks, and no chunk as a whole message", () => {
    const large = { ...create, fields: { ...create.fields, notes: "Stone fruit and jasmine. ".repeat(20_000) } };
    const pieces = frames(encode(large), large.id);
    expect(pieces.length).toBeGreaterThan(1);
    const chunks = pieces.map((piece) => decodeServerFrame(piece.text));
    expect(chunks.every((chunk) => chunk.ok && chunk.message.type === "chunk")).toBe(true);
    const text = chunks.map((chunk) => (chunk.ok && chunk.message.type === "chunk" ? chunk.message.data : "")).join("");
    expect(decodeServerMessage(text)).toEqual({ ok: true, message: large });
    expect(decodeServerMessage(pieces[0]!.text)).toMatchObject({ ok: false, problem: "A chunked message must not be a chunk itself" });
    expect(decodeServerFrame(frame({ type: "chunk", id: "write-1", index: -1, count: 2, data: "" }))).toMatchObject({ ok: false });
  });

  it("reads the answers to a write: the record Decaid returned, or its refusal", () => {
    for (const message of [
      written,
      { ...written, updatedAt: null },
      { ...written, writtenFields: [], linked: true, contentDecidedAt: "2026-10-08T12:00:00.000Z" },
      refused,
      { ...refused, status: null, error: "Decaid did not answer: Fetch timed out" },
    ]) {
      expect(decodePluginMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(decodePluginMessage(frame({ ...written, linked: "yes" }))).toMatchObject({ ok: false, problem: "written.linked must be true or false" });
    expect(decodePluginMessage(frame({ ...written, contentDecidedAt: 7 })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...written, updatedAt: undefined }))).toMatchObject({ ok: false, problem: "written.updatedAt must be a UTC time such as 2026-10-05T14:07:03.341Z" });
    expect(decodePluginMessage(frame({ ...written, record: "record" }))).toMatchObject({ ok: false, problem: "written.record must be an object" });
    for (const writtenFields of [undefined, "archived", [7], Array.from({ length: MAX_WRITTEN_FIELDS + 1 }, () => "notes")]) {
      expect(decodePluginMessage(frame({ ...written, writtenFields }))).toMatchObject({ ok: false, problem: `written.writtenFields must be an array of at most ${MAX_WRITTEN_FIELDS} valid entries` });
    }
    expect(decodePluginMessage(frame({ ...refused, status: undefined }))).toMatchObject({ ok: false, problem: "writeRefused.status must be a whole number" });
    expect(decodePluginMessage(frame({ ...refused, error: "e".repeat(MAX_REFUSAL_LENGTH) })).ok).toBe(true);
    expect(decodePluginMessage(frame({ ...refused, error: "e".repeat(MAX_REFUSAL_LENGTH + 1) }))).toMatchObject({
      ok: false,
      problem: `writeRefused.error must be at most ${MAX_REFUSAL_LENGTH} characters`,
    });
  });

  it("reads a delete of a record of a hard-deleted item, and its answer", () => {
    const remove: LibraryDelete = { type: "delete", id: "delete-1", kind: "beanBatch", globalId, localId: "eee958b7-d2cf-49a8-9d0b-3ec5ec4cabca" };
    const deleted: ItemDeleted = { type: "deleted", id: "delete-1", kind: "beanBatch", globalId, localId: remove.localId };
    expect(decodeServerMessage(frame(remove))).toEqual({ ok: true, message: remove });
    expect(decodePluginMessage(frame(deleted))).toEqual({ ok: true, message: deleted });
    expect(decodePluginMessage(frame({ ...refused, id: "delete-1", kind: "beanBatch" }))).toMatchObject({ ok: true });
    expect(decodeServerMessage(frame({ ...remove, globalId: "batch-1" }))).toMatchObject({ ok: false, problem: "delete.globalId must be a UUID" });
    for (const localId of [undefined, null, "", "a".repeat(MAX_RECORD_ID_LENGTH + 1)]) {
      expect(decodeServerMessage(frame({ ...remove, localId })).ok).toBe(false);
      expect(decodePluginMessage(frame({ ...deleted, localId })).ok).toBe(false);
    }
    expect(LIBRARY_KINDS.filter(isDeletedKind)).toEqual(["bean", "beanBatch", "grinder", "profile", "basket", "tool", "recipe"]);
    for (const kind of ["workflow", "settings", "shot", ""]) expect(isDeletedKind(kind)).toBe(false);
    // A Profile's record is named by Decaid's id, which is its global id too.
    const profileId = "profile:bf1ca48b9c7389c7d146";
    const profile: LibraryDelete = { type: "delete", id: "delete-2", kind: "profile", globalId: profileId, localId: profileId };
    expect(decodeServerMessage(frame(profile))).toEqual({ ok: true, message: profile });
    expect(decodePluginMessage(frame({ ...deleted, id: "delete-2", kind: "profile", globalId: profileId, localId: profileId }))).toMatchObject({ ok: true });
    expect(decodeServerMessage(frame({ ...profile, globalId: "profile:\u0000" })).ok).toBe(false);
  });

  it("reads a leave-out of a record the Library leaves out, and its answer", () => {
    const leave: LeaveOut = { type: "leaveOut", id: "leave-1", kind: "grinder", localId: "eee958b7-d2cf-49a8-9d0b-3ec5ec4cabca" };
    const setAside: ItemLeftOut = { type: "leftOut", id: "leave-1", kind: "grinder", localId: leave.localId, outcome: "setAside" };
    const refusedOne: ItemLeftOut = { ...setAside, outcome: "refused", status: 500, error: "Decaid failed" };
    expect(decodeServerMessage(frame(leave))).toEqual({ ok: true, message: leave });
    expect(decodePluginMessage(frame(setAside))).toEqual({ ok: true, message: setAside });
    expect(decodePluginMessage(frame(refusedOne))).toEqual({ ok: true, message: refusedOne });
    expect(decodePluginMessage(frame({ ...refusedOne, status: null }))).toMatchObject({ ok: true });
    expect(LEFT_OUT_OUTCOMES).toEqual(["setAside", "gone", "taken", "refused"]);
    expect(decodePluginMessage(frame({ ...setAside, outcome: "archived" }))).toMatchObject({
      ok: false,
      problem: "leftOut.outcome must be one of setAside, gone, taken, refused",
    });
    expect(decodePluginMessage(frame({ ...refusedOne, error: "a".repeat(MAX_REFUSAL_LENGTH + 1) })).ok).toBe(false);
    for (const localId of [undefined, null, "", "a".repeat(MAX_RECORD_ID_LENGTH + 1)]) {
      expect(decodeServerMessage(frame({ ...leave, localId })).ok).toBe(false);
      expect(decodePluginMessage(frame({ ...setAside, localId })).ok).toBe(false);
    }
    // A Profile's record is named by Decaid's id.
    const profile: LeaveOut = { type: "leaveOut", id: "leave-2", kind: "profile", localId: "profile:bf1ca48b9c7389c7d146" };
    expect(decodeServerMessage(frame(profile))).toEqual({ ok: true, message: profile });
  });

  it("names a Profile by Decaid's id, which is the same on every tablet, and every other kind by a global id", () => {
    const profileId = "profile:bf1ca48b9c7389c7d146";
    const profile: LibraryWrite = { type: "write", id: "write-2", kind: "profile", globalId: profileId, localId: profileId, fields: { visibility: "hidden" } };
    expect(decodeServerMessage(frame(profile))).toEqual({ ok: true, message: profile });
    expect(decodePluginMessage(frame({ ...written, kind: "profile", globalId: profileId, record: { id: profileId } }))).toMatchObject({ ok: true });
    expect(decodePluginMessage(frame({ ...refused, kind: "profile", globalId: profileId }))).toMatchObject({ ok: true });
    for (const globalId of ["", "p".repeat(MAX_RECORD_ID_LENGTH + 1), "profile:\u0000", 7]) {
      expect(decodeServerMessage(frame({ ...profile, globalId }))).toMatchObject({
        ok: false,
        problem: `write.globalId must be a Profile's id of 1 to ${MAX_RECORD_ID_LENGTH} characters without NUL`,
      });
    }
    // Another kind's is a global id, whatever a Profile's may be.
    expect(decodeServerMessage(frame({ ...create, globalId: profileId }))).toMatchObject({ ok: false, problem: "write.globalId must be a UUID" });
    expect(itemIdRule("profile").test(profileId)).toBe(true);
    expect(itemIdRule("bean").test(profileId)).toBe(false);
    expect(itemIdRule("beanBatch").test(globalId)).toBe(true);
    expect(itemIdRule("grinder").test(globalId)).toBe(true);
    expect(itemIdRule("grinder").test(profileId)).toBe(false);
    expect(LIBRARY_KINDS.every(isLibraryKind)).toBe(true);
    expect(isLibraryKind("favourite")).toBe(false);
  });

  it("checks each kind's ids as the kind declares them, which need not be UUIDs", () => {
    // A DYE2 id and a recipe slot number, which are no UUIDs.
    const ids = ["bskt-1790543325397", "3"];
    for (const kind of LIBRARY_KINDS) {
      const rule = itemIdRule(kind);
      expect(rule).toBe(LIBRARY_ITEM_KINDS[kind].id);
      for (const id of [globalId, ...ids]) {
        const message = { ...create, kind, globalId: id };
        expect(decodeServerMessage(frame(message))).toEqual(rule.test(id) ? { ok: true, message } : { ok: false, error: "protocol_error", problem: `write.globalId ${rule.problem}` });
      }
    }
    // A Profile declares Decaid's ids, which any record id is; a bean declares global ids.
    for (const id of ids) {
      expect(itemIdRule("profile").test(id)).toBe(true);
      expect(decodePluginMessage(frame({ ...written, kind: "profile", globalId: id }))).toMatchObject({ ok: true });
      expect(decodePluginMessage(frame({ ...refused, kind: "profile", globalId: id }))).toMatchObject({ ok: true });
      expect(decodePluginMessage(frame({ ...refused, globalId: id }))).toMatchObject({ ok: false, problem: "writeRefused.globalId must be a UUID" });
    }
    // The shared settings, a Workflow and a kind this side does not know are named by UUIDs.
    for (const kind of ["settings", "workflow", "favourite"]) {
      expect(itemIdRule(kind)).toBe(GLOBAL_ITEM_ID);
      expect(itemIdRule(kind).test(ids[0])).toBe(false);
    }
  });

  it("derives the Library's lists and their order from each kind's description", () => {
    expect(LIBRARY_LISTS).toEqual(LIBRARY_KINDS.map((kind) => LIBRARY_ITEM_KINDS[kind].list));
    for (const kind of LIBRARY_KINDS) expect(listKind(LIBRARY_ITEM_KINDS[kind].list)).toBe(kind);
    // A Bean Batch's records are made under its bean's, so they go first.
    expect(parentKind("beanBatch")).toBe("bean");
    expect(parentKind("bean")).toBeUndefined();
    expect(childKinds("bean")).toEqual(["beanBatch"]);
    expect(parentList("beanBatches")).toBe("beans");
    expect(parentList("grinders")).toBeUndefined();
    expect(childLists("beans")).toEqual(["beanBatches"]);
    expect(childLists("profiles")).toEqual([]);
    expect(REMOVAL_ORDER).toEqual(["beanBatch", "bean", "grinder", "profile", "basket", "tool", "recipe"]);
    // Every kind's records are made under a kind listed before it, or none.
    for (const kind of LIBRARY_KINDS) {
      const parent = parentKind(kind);
      if (parent !== undefined) expect(LIBRARY_KINDS.indexOf(parent)).toBeLessThan(LIBRARY_KINDS.indexOf(kind));
    }
  });

  it("finds the global id a record carries in its extras, in lower case", () => {
    expect(isGlobalId(globalId)).toBe(true);
    expect(isGlobalId("bean-1")).toBe(false);
    expect(globalIdOf(written.record)).toBe(globalId);
    expect(globalIdOf({ extras: { bcUuid: "x", [GLOBAL_ID_KEY]: globalId.toUpperCase() } })).toBe(globalId);
    for (const record of [{}, { extras: null }, { extras: { [GLOBAL_ID_KEY]: "bean-1" } }, { extras: [globalId] }, null, "record"]) {
      expect(globalIdOf(record)).toBeNull();
    }
  });

  it("reads Baskets and Tools from DYE2's lists, whose records carry their global id in a field of their own", () => {
    expect(dye2Key("basket")).toBe("baskets");
    expect(dye2Key("tool")).toBe("equipment");
    expect(dye2Key("bean")).toBeUndefined();
    expect(LIBRARY_ITEM_KINDS.basket.list).toBe("dye2Baskets");
    expect(LIBRARY_ITEM_KINDS.tool.list).toBe("dye2Equipment");
    for (const list of ["dye2Recipes", "dye2Equipment", "dye2Baskets"]) expect(isDye2List(list)).toBe(true);
    expect(isDye2List("beans")).toBe(false);
    expect(Object.values(DYE2_LISTS)).toEqual(["recipes", "equipment", "baskets"]);
    const record = { id: "5a792f42-b6ff-44e0-a58c-ed165741b789", name: "Basket", [GLOBAL_ID_KEY]: globalId.toUpperCase() };
    expect(dye2GlobalIdOf(record)).toBe(globalId);
    expect(recordGlobalId("basket", record)).toBe(globalId);
    // A bean's is in its extras, not a field of its own.
    expect(recordGlobalId("bean", record)).toBeNull();
    expect(recordGlobalId("bean", written.record)).toBe(globalId);
    for (const other of [{}, { [GLOBAL_ID_KEY]: "basket-1" }, { extras: { [GLOBAL_ID_KEY]: globalId } }, null]) expect(dye2GlobalIdOf(other)).toBeNull();
  });

  it("recognises a DYE2 list only as an array of records each with an id of its own", () => {
    const list = [{ id: "1", name: "a" }, { id: "2", name: "b", extra: [1] }];
    expect(dye2Records(list)).toBe(list);
    expect(dye2Records([])).toEqual([]);
    for (const value of [
      null,
      {},
      { "1": { id: "1" } },
      "[]",
      [{ id: "1" }, "2"],
      [{ id: "1" }, null],
      [{ id: "1" }, [{ id: "2" }]],
      [{ name: "no id" }],
      [{ id: 1 }],
      [{ id: "" }],
      [{ id: "a".repeat(MAX_RECORD_ID_LENGTH + 1) }],
      [{ id: "1" }, { id: "1" }],
    ]) {
      expect(dye2Records(value)).toBeNull();
    }
  });

  it("recognises DYE2's recipes under any record id, each in a Recipe Slot from 1 to 9 by its stripSlot while shown on the strip, or none", () => {
    expect(dye2Key("recipe")).toBe("recipes");
    expect(LIBRARY_ITEM_KINDS.recipe.list).toBe("dye2Recipes");
    // Recipes are written last, as they name the other kinds by the tablet's ids.
    expect(LIBRARY_KINDS.at(-1)).toBe("recipe");
    // A UUID from DYE2's editor, `recipe-…` from its save-recipe, and a slot's number from before DYE2 v0.1.25.
    const recipes = [{ id: "3f2b8c1e-5d7a-4e9b-8c2d-1a6f0e4b7c93", stripSlot: 1 }, { id: "recipe-mh2k9x1abc", stripSlot: null }, { id: "4" }];
    expect(dye2Records(recipes)).toBe(recipes);
    expect(recipes.map(recipeSlotOf)).toEqual([1, null, null]);
    for (const slot of [0, 10, 1.5, 6.5, "2", "7", -1, null, undefined]) {
      expect(isRecipeSlot(slot)).toBe(false);
      expect(recipeSlotOf({ id: "a", stripSlot: slot })).toBeNull();
    }
    // DYE2 holds, shows and keeps a stripSlot of 6 to 9, and places one only in 1 to 5 itself (#506).
    for (const slot of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      expect(isRecipeSlot(slot)).toBe(true);
      expect(recipeSlotOf({ id: "a", stripSlot: slot })).toBe(slot);
    }
    // Hidden from the strip, it is in none, whatever its stripSlot says, as Streamline's long-press Clear leaves one (DYE2 v0.1.32's stripTargetOf).
    expect(recipeSlotOf({ id: "a", stripSlot: 2, showOnStreamlineDashboard: false })).toBeNull();
    expect(recipeSlotOf({ id: "a", stripSlot: 2, showOnStreamlineDashboard: true })).toBe(2);
    expect(recipeSlotOf({ id: "a", stripSlot: 7, showOnStreamlineDashboard: false })).toBeNull();
    expect(RECIPE_SLOTS).toBe(9);
    expect(RECIPE_SLOT_FIELD).toBe("stripSlot");
  });

  it("keeps a grind setting as DYE2 v0.1.32 does: a number where it reads as one, otherwise the text as typed", () => {
    expect(["2.5", " 3 ", 2.5, 0].map(grindSettingOf)).toEqual([2.5, 3, 2.5, 0]);
    // A three-dial grinder's setting, a stepped one's, and a word stay text, trimmed.
    expect(["1.5.", "1.1.0", " 15 clicks ", "fine"].map(grindSettingOf)).toEqual(["1.5.", "1.1.0", "15 clicks", "fine"]);
    expect(["", "  ", null, undefined, Number.NaN, {}].map(grindSettingOf)).toEqual([null, null, null, null, null, null]);
    // Two are the same where both read as the same number, however written, and otherwise where their text is.
    for (const [a, b] of [[".5", "0.5"], ["5.", 5], ["1e1", 10], [" 3 ", "3"], [" fine", "fine "], [null, ""]] as const) expect(sameGrindSetting(a, b), `${a} ${b}`).toBe(true);
    for (const [a, b] of [[".5", "0.6"], ["1.5.", 1.5], ["fine", "Fine"], [null, 0]] as const) expect(sameGrindSetting(a, b), `${a} ${b}`).toBe(false);
  });

  it("reads the recipe a Workflow names by its record id, as DYE2 does, and fingerprints a profile as DYE2 v0.1.33 does, whatever its key order", () => {
    expect(DYE2_RECIPE_FIELD).toBe("context.extras.dye.recipeId");
    expect(dye2RecipeIdOf({ context: { extras: { dye: { v: 1, recipeId: "recipe-mh2k9x1abc" } } } })).toBe("recipe-mh2k9x1abc");
    expect(dye2RecipeIdOf({ context: { extras: { dye: { recipeId: 3 } } } })).toBe("3");
    for (const id of [null, "", undefined]) expect(dye2RecipeIdOf({ context: { extras: { dye: { recipeId: id } } } })).toBeNull();
    expect(dye2RecipeIdOf({ context: { extras: { dye: { selection: { kind: "recipe", id: "1" } } } } })).toBeNull();
    const step = (name: string, temperature: number, limiter: unknown) => ({ name, pump: "pressure", transition: "fast", exit: null, volume: 0, seconds: 10, weight: null, temperature, sensor: "coffee", pressure: 9, limiter });
    const raw = { title: "Adaptive", tank_temperature: 0, steps: [step("fill", 93, { value: 0, range: 0.6 }), step("pour", 90, { value: 9, range: 0.6 })] };
    const profile = profileOf(raw)!;
    const sentByStreamline = { ...profile, steps: [{ ...profile.steps[0]!, temperature: 92, limiter: null }, { ...profile.steps[1]!, temperature: 89 }] };
    expect(dye2Fingerprint(sentByStreamline)).toBe(dye2Fingerprint(profile));
    expect(dye2Fingerprint({ ...profile, target_weight: 40 })).toBe(dye2Fingerprint(profile));
    expect(dye2Fingerprint({ ...profile, title: "Other" })).not.toBe(dye2Fingerprint(profile));
    expect(dye2Fingerprint(null)).toBeNull();
    // Every object's keys sorted, as DYE2's `sortKeysReplacer` writes them (decentespresso/dye2#43): the same text as DYE2's.
    const reversed = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).reverse());
    const reordered = profileOf(reversed({ ...raw, steps: raw.steps.map((each) => reversed({ ...each, limiter: reversed(each.limiter as Record<string, unknown>) })) }));
    expect(dye2Fingerprint(reordered)).toBe(dye2Fingerprint(profile));
    const fields = '"pressure":9,"pump":"pressure","seconds":10,"sensor":"coffee","transition":"fast","volume":0,"weight":null';
    expect(dye2Fingerprint(profile)).toBe(
      `{"steps":[{"exit":null,"limiter":null,"name":"fill",${fields}},{"exit":null,"limiter":{"range":0.6,"value":9},"name":"pour",${fields}}],"tank_temperature":0,"title":"Adaptive"}`,
    );
  });

  it("names each steam, hot water and flush setting a Recipe may hold by DYE2's name and the Workflow's, a Loaded Recipe part of its own", () => {
    expect(Object.keys(RECIPE_SETTINGS)).toHaveLength(11);
    expect(RECIPE_SETTINGS.flushDuration).toEqual({ dye2: "flushS", workflow: "rinseData.duration", whole: true });
    expect(RECIPE_SETTINGS.steamStopTemperature).toEqual({ dye2: "steamStopAtTempC", workflow: "steamSettings.stopAtTemperature", whole: false });
    for (const [setting, { workflow }] of Object.entries(RECIPE_SETTINGS)) expect(LOADED_RECIPE_PARTS[setting as keyof typeof LOADED_RECIPE_PARTS]).toEqual([workflow]);
    // Steam is off below 135 °C, as Decaid judges it; a Workflow saying nothing of it has it on.
    expect(steamOff({ steamSettings: { targetTemperature: 0 } })).toBe(true);
    expect(steamOff({ steamSettings: { targetTemperature: 134 } })).toBe(true);
    expect(steamOff({ steamSettings: { targetTemperature: 135 } })).toBe(false);
    expect(steamOff({})).toBe(false);
  });

  it("reads a steam time of 1 to 255 s as a Recipe holds one: 0 is steam off from Streamline v0.2.22, so none, and a longer one is the DE1's 255 s (#394)", () => {
    expect([1, 30, 255].map(steamTimeOf)).toEqual([1, 30, 255]);
    expect([256, 300].map(steamTimeOf)).toEqual([255, 255]);
    expect([0, 0.5, -1, null, undefined, "30", Number.NaN].map(steamTimeOf)).toEqual([null, null, null, null, null, null, null]);
  });

  it("reads a recipe as holding Off by either half, a steam temperature below 135 °C or a steam time below 1 s, as DYE2 and Streamline apply one as steam off whole (#616)", () => {
    expect(STEAM_OFF_VALUE).toBe(0);
    for (const [temperature, duration] of [[0, 0], [0, null], [0, 30], [134, 30], [null, 0], [150, 0], [150, 0.5]]) expect(steamHeldOff(temperature, duration), `${temperature}, ${duration}`).toBe(true);
    for (const [temperature, duration] of [[135, 1], [150, 30], [150, null], [null, 30], [null, null], [undefined, undefined], ["0", "0"]]) {
      expect(steamHeldOff(temperature, duration), `${temperature}, ${duration}`).toBe(false);
    }
  });

  it("matches Baskets and Tools by name, ignoring case and white space at either end", () => {
    expect(equipmentMatchKey("  20g High-flow ")).toBe(equipmentMatchKey("20G HIGH-FLOW"));
    expect(equipmentMatchKey("20g High flow")).not.toBe(equipmentMatchKey("20g High-flow"));
  });

  it("reads a remove of a record from one of DYE2's lists, and its answers", () => {
    const localId = "f204e0d6-cfa8-4fd9-9316-de2e6f0ae8e6";
    const remove: LibraryRemove = { type: "remove", id: "remove-1", kind: "tool", globalId, localId };
    expect(decodeServerMessage(frame(remove))).toEqual({ ok: true, message: remove });
    expect(decodeServerMessage(frame({ ...remove, globalId: "tool-1" }))).toMatchObject({ ok: false, problem: "remove.globalId must be a UUID" });
    for (const bad of [undefined, null, "", "a".repeat(MAX_RECORD_ID_LENGTH + 1)]) expect(decodeServerMessage(frame({ ...remove, localId: bad })).ok).toBe(false);
    const removed: ItemRemoved = { type: "removed", id: "remove-1", kind: "tool", globalId, localId };
    expect(decodePluginMessage(frame(removed))).toEqual({ ok: true, message: removed });
    expect(decodePluginMessage(frame({ ...removed, localId: "" })).ok).toBe(false);
    const unrecognised: ListUnrecognised = { type: "listUnrecognised", id: "remove-1", kind: "tool" };
    expect(decodePluginMessage(frame(unrecognised))).toEqual({ ok: true, message: unrecognised });
    expect(decodePluginMessage(frame({ ...unrecognised, kind: "" })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...unrecognised, id: undefined })).ok).toBe(false);
  });

  it("compares the values records hold as JSON, a field left out being the same as null", () => {
    expect(sameValue({ a: 1, b: [1, { c: "x" }] }, { b: [1, { c: "x" }], a: 1 })).toBe(true);
    expect(sameValue({ a: 1, gone: null }, { a: 1 })).toBe(true);
    expect(sameValue(undefined, null)).toBe(true);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
    expect(sameValue({ a: 1 }, { a: "1" })).toBe(false);
    expect(sameValue([], {})).toBe(false);
    expect(sameValue(0, null)).toBe(false);
  });
});

describe("Settings Edits", () => {
  const edit: SettingsEdit = {
    type: "settingsEdit",
    id: "0193a6f2-5c1e-7d3a-9b4f-1e2d3c4b5a69",
    collection: "machineSettings",
    fields: { fan: 40 },
    expected: { fan: 50 },
    timeLeftMs: 59_870,
  };
  const written: SettingsEdited = { type: "settingsEdited", id: edit.id, outcome: "written", values: { fan: 40 } };

  it("reads an edit, accepting fields it does not know, and refuses one without an id, its fields, what they are expected to hold or the time it has left", () => {
    expect(decodeServerMessage(frame(edit))).toEqual({ ok: true, message: edit });
    expect(decodeServerMessage(frame({ ...edit, target: "flow" }))).toMatchObject({ ok: true });
    expect(decodeServerMessage(frame({ ...edit, id: "edit-1" }))).toMatchObject({ ok: false, problem: "settingsEdit.id must be a UUID" });
    expect(decodeServerMessage(frame({ ...edit, collection: "" }))).toMatchObject({ ok: false, problem: "settingsEdit.collection must not be empty" });
    expect(decodeServerMessage(frame({ ...edit, fields: [40] }))).toMatchObject({ ok: false, problem: "settingsEdit.fields must be an object" });
    expect(decodeServerMessage(frame({ ...edit, expected: undefined }))).toMatchObject({ ok: false, problem: "settingsEdit.expected must be an object" });
    for (const timeLeftMs of [undefined, -1, 1.5]) expect(decodeServerMessage(frame({ ...edit, timeLeftMs })).ok).toBe(false);
  });

  it("reads a wake schedule's edit: an add without an id, and a change or delete naming its schedule", () => {
    const presence = { ...edit, collection: "presenceSettings", expected: {} };
    const added: SettingsEdit = { ...presence, schedule: { action: "add" }, fields: { time: "06:30", daysOfWeek: [], enabled: true, keepAwakeFor: null } };
    const deleted: SettingsEdit = { ...presence, schedule: { action: "delete", id: "a2c4e6f8" }, fields: {}, expected: { id: "a2c4e6f8", time: "06:30", daysOfWeek: [], enabled: true } };
    for (const message of [added, deleted, { ...deleted, schedule: { action: "change", id: "a2c4e6f8" } }]) {
      expect(decodeServerMessage(frame(message))).toEqual({ ok: true, message });
    }
    expect(decodeServerMessage(frame({ ...added, schedule: { action: "move" } }))).toMatchObject({ ok: false, problem: expect.stringContaining("settingsEdit.schedule.action must be one of add, change, delete") });
    expect(decodeServerMessage(frame({ ...added, schedule: { action: "add", id: "a2c4e6f8" } }))).toMatchObject({ ok: false, problem: "settingsEdit.schedule.id must be absent" });
    expect(decodeServerMessage(frame({ ...deleted, schedule: { action: "delete" } }))).toMatchObject({ ok: false, problem: "settingsEdit.schedule.id must be a string" });
    expect(decodeServerMessage(frame({ ...deleted, schedule: { action: "delete", id: "" } })).ok).toBe(false);
    expect(decodeServerMessage(frame({ ...deleted, schedule: "delete" })).ok).toBe(false);
  });

  it("reads its answer: written, with the values read back where they could be, or refused, with why", () => {
    const refusals: SettingsEdited[] = [
      { type: "settingsEdited", id: edit.id, outcome: "refused", reason: "machineBusy", state: "espresso" },
      { type: "settingsEdited", id: edit.id, outcome: "refused", reason: "changedSince", values: { fan: 30 } },
      { type: "settingsEdited", id: edit.id, outcome: "refused", reason: "expired" },
      { type: "settingsEdited", id: edit.id, outcome: "refused", reason: "decaid", status: 500, message: "DeviceNotConnectedException: machine not connected" },
      { type: "settingsEdited", id: edit.id, outcome: "refused", reason: "decaid", status: null, message: "Decaid did not answer", values: { fan: 50 } },
    ];
    expect(SETTINGS_EDITED_REFUSALS).toEqual(["machineBusy", "changedSince", "expired", "decaid"]);
    for (const answer of [written, { ...written, values: undefined }, ...refusals]) {
      expect(decodePluginMessage(frame(answer))).toEqual({ ok: true, message: JSON.parse(frame(answer)) });
    }
    expect(decodePluginMessage(frame({ ...written, outcome: "applied" }))).toMatchObject({ ok: false, problem: "settingsEdited.outcome must be one of written, refused" });
    expect(decodePluginMessage(frame({ ...written, reason: "expired" }))).toMatchObject({ ok: false, problem: "settingsEdited.reason must be absent" });
    expect(decodePluginMessage(frame({ ...written, values: [40] }))).toMatchObject({ ok: false, problem: "settingsEdited.values must be an object" });
    expect(decodePluginMessage(frame({ ...refusals[0], reason: "busy" })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...refusals[0], state: "" })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...refusals[3], status: undefined })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...refusals[3], message: "a".repeat(MAX_REFUSAL_LENGTH + 1) })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...written, id: "edit-1" }))).toMatchObject({ ok: false, problem: "settingsEdited.id must be a UUID" });
  });

  it("reads the id Decaid gave a wake schedule an edit added", () => {
    const added: SettingsEdited = { ...written, values: { id: "a2c4e6f8", time: "06:30", daysOfWeek: [], enabled: true, keepAwakeFor: null }, scheduleId: "a2c4e6f8" };
    expect(decodePluginMessage(frame(added))).toEqual({ ok: true, message: added });
    expect(decodePluginMessage(frame({ ...added, scheduleId: "" })).ok).toBe(false);
    expect(decodePluginMessage(frame({ ...added, scheduleId: 7 })).ok).toBe(false);
  });
});

describe("Delivery ids", () => {
  const observedAt = "2026-10-05T14:07:03.341Z";
  const deliveries = [
    { type: "shot", shotId: "shot-1", shot: {} },
    { type: "shotUpdated", shotId: "shot-1", shot: {} },
    { type: "shotIndex", shots: [] },
    { type: "steam", steamId: "steam-1", steamedAt: observedAt, steam: {} },
    { type: "steamIndex", steams: [] },
    { type: "workflow", observedAt, workflow: {} },
    { type: "machineState", observedAt, state: "idle", substate: "idle" },
    { type: "collection", name: "scaleInfo", available: false },
    { type: "written", kind: "bean", globalId: "6a1c3d2e-4b5f-4a7e-9c8d-0e1f2a3b4c5d", record: {}, updatedAt: null, writtenFields: [] },
    { type: "writeRefused", kind: "bean", globalId: "6a1c3d2e-4b5f-4a7e-9c8d-0e1f2a3b4c5d", status: 400, error: "" },
    { type: "deleted", kind: "bean", globalId: "6a1c3d2e-4b5f-4a7e-9c8d-0e1f2a3b4c5d", localId: "8ac511b9-81a6-4066-9a5e-5b67da092efc" },
    { type: "leftOut", kind: "bean", localId: "8ac511b9-81a6-4066-9a5e-5b67da092efc", outcome: "gone" },
  ];

  it("are at most MAX_ID_LENGTH characters on every delivery, and a longer one is refused without being repeated", () => {
    const longest = "a".repeat(MAX_ID_LENGTH);
    const longer = "b".repeat(MAX_ID_LENGTH + 1);
    for (const delivery of deliveries) {
      expect(decodePluginMessage(frame({ ...delivery, id: longest }))).toEqual({ ok: true, message: { ...delivery, id: longest } });
      expect(decodePluginMessage(frame({ ...delivery, id: longer }))).toEqual({
        ok: false,
        error: "protocol_error",
        problem: `${delivery.type}.id must be at most ${MAX_ID_LENGTH} characters`,
      });
    }
  });

  it("are counted in UTF-16 code units, as JavaScript counts a string's length", () => {
    const pairs = "\u{1D11E}".repeat(MAX_ID_LENGTH / 2);
    expect(decodePluginMessage(frame({ ...deliveries[0], id: pairs })).ok).toBe(true);
    expect(decodePluginMessage(frame({ ...deliveries[0], id: `${pairs}a` })).ok).toBe(false);
  });
});

describe("Record ids", () => {
  it("are the Shot and Steam Record ids the server stores: 1 to MAX_RECORD_ID_LENGTH code units, without NUL", () => {
    expect(isRecordId("5f0c9f0e-7d0e-4a8b-9a51-2f3b4c5d6e7f")).toBe(true);
    expect(isRecordId("a".repeat(MAX_RECORD_ID_LENGTH))).toBe(true);
    expect(isRecordId("\u{1D11E}".repeat(MAX_RECORD_ID_LENGTH / 2))).toBe(true);
    for (const value of ["", "a".repeat(MAX_RECORD_ID_LENGTH + 1), "shot\u0000", 1, null, undefined]) expect(isRecordId(value)).toBe(false);
  });
});

