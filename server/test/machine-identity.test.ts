import { CLOSE_CODES, MAX_HARDWARE_LENGTH } from "@decent-sync/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type CreatedMachine, type MachineView } from "./support/admin-api.js";
import { LoadedTablets } from "./support/loaded-tablets.js";
import { waitForLockWaits } from "./support/lock-waits.js";
import { RawConnection, type SimulatedTablet, type SimulatedTabletOptions, derivedDe1Pro, helloWith, settingsFor } from "./support/simulated-tablet.js";
import { runAsSteps } from "./support/steps.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 1: who a connecting tablet is (ADR-0004, ADR-0015). Raw frames and
// simulated tablets running the built plugin connect to a real server on a
// fresh database; assertions go through the REST API. Hardware ids are made
// up: serials from 10001, connection ids from 00:00:5E:00:53:xx.

const HEARTBEAT_SECONDS = 0.5;
const FIXTURE_CONNECTION_ID = "00:00:5E:00:53:01";
const de1Pro = (serial: string) => ({ model: "DE1Pro", serial, firmware: "1333" });

describe("Machine identity", () => {
  let server: TestServer;
  let api: AdminApi;
  const tablets = new LoadedTablets();
  const connections: RawConnection[] = [];

  const loadTablet = (settings: Record<string, unknown>, options: Omit<SimulatedTabletOptions, "settings"> = {}) => tablets.load({ settings, ...options });

  /** Opens a raw connection and sends a hello, resolving with the connection once the server answers. */
  const connect = async (hello: Record<string, unknown>) => {
    const raw = await RawConnection.open(server.url);
    connections.push(raw);
    raw.send(hello);
    await raw.message(0);
    return raw;
  };

  const expectWelcomed = (raw: RawConnection) => expect(raw.messages[0]).toMatchObject({ type: "welcome" });

  const expectRefusal = async (raw: RawConnection, code: keyof typeof CLOSE_CODES) => {
    expect(await raw.closed).toEqual({ code: CLOSE_CODES[code], reason: code });
    const error = raw.messages.at(-1) as { type: string; code: string; message: string };
    expect(error).toEqual({ type: "error", code, message: expect.any(String) });
    return error.message;
  };

  /** A machine entry whose token a raw connection has bound to DE1Pro `serial` from `connectionId`. */
  const boundMachine = async (name: string, serial: string, connectionId: string) => {
    const created = await api.createMachine(name);
    const raw = await connect(helloWith(created.token, { machine: de1Pro(serial), connectionId }));
    expectWelcomed(raw);
    await raw.close();
    await api.waitForMachine(name, (machine) => !machine.online);
    return created;
  };

  beforeAll(async () => {
    server = await startTestServer({
      env: { SYNC_HELLO_TIMEOUT_SECONDS: "1", SYNC_HEARTBEAT_SECONDS: String(HEARTBEAT_SECONDS) },
    });
    api = await AdminApi.setUp(server.url);
  });
  afterEach(async () => {
    await Promise.all(connections.splice(0).map((raw) => raw.terminate()));
  });
  afterAll(async () => {
    await tablets.unloadAll();
    await server?.stop();
  });

  describe("binding and aliases (raw frames)", () => {
    runAsSteps();

    let lab: CreatedMachine;

    it("binds a token to the first hardware it reports, remembering the connection id and versions", async () => {
      lab = await boundMachine("Lab", "10001", "00:00:5E:00:53:10");
      expect(await api.machineNamed("Lab")).toMatchObject({
        model: "DE1Pro",
        serial: "10001",
        identification: "identified",
        reported: { model: "DE1Pro", serial: "10001", firmware: "1333" },
        connectionId: "00:00:5E:00:53:10",
        pluginVersion: "0.1.0",
        decaidVersion: "0.9.3+3265",
        aliases: ["00:00:5E:00:53:10"],
        mismatch: null,
        lastRefusal: null,
      });
    });

    it("keeps the same Machine for a new tablet on the same hardware, remembering its connection id too", async () => {
      const before = await api.machines();
      const raw = await connect(helloWith(lab.token, { machine: de1Pro("10001"), connectionId: "00:00:5E:00:53:11" }));
      expectWelcomed(raw);

      const after = await api.machines();
      expect(after.map((machine) => machine.id)).toEqual(before.map((machine) => machine.id));
      expect(after.find((machine) => machine.name === "Lab")).toMatchObject({
        id: lab.machine.id,
        identification: "identified",
        connectionId: "00:00:5E:00:53:11",
        aliases: ["00:00:5E:00:53:10", "00:00:5E:00:53:11"],
        online: true,
      });
    });

    it("recognises the Machine by a known alias when its tablet reports no hardware", async () => {
      const raw = await connect(helloWith(lab.token, { machine: null, connectionId: "00:00:5E:00:53:10" }));
      expectWelcomed(raw);
      expect(await api.machineNamed("Lab")).toMatchObject({ identification: "identified", model: "DE1Pro", serial: "10001" });
    });

    it("shows hardware not yet reported, keeping the binding, when no hardware comes from an unknown connection id", async () => {
      const raw = await connect(helloWith(lab.token, { connectionId: "00:00:5E:00:53:19" }));
      expectWelcomed(raw);
      expect(await api.machineNamed("Lab")).toMatchObject({
        identification: "hardwareNotReported",
        model: "DE1Pro",
        serial: "10001",
        mismatch: null,
        // An unconfirmed connection id is not remembered.
        aliases: ["00:00:5E:00:53:10", "00:00:5E:00:53:11"],
      });
    });

    it("replaces a connection with a second one using the same token, and the stale close leaves the Machine online", async () => {
      const first = await connect(helloWith(lab.token, { machine: de1Pro("10001") }));
      const second = await connect(helloWith(lab.token, { machine: de1Pro("10001") }));
      expectWelcomed(second);
      expect(await expectRefusal(first, "replaced")).toMatch(/newer connection/);

      // The replaced connection's close reaches the server after the replacement.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await api.machineNamed("Lab")).toMatchObject({ online: true });
      await second.terminate();
      await api.waitForMachine("Lab", (machine) => !machine.online);
    });
  });

  describe("mismatches and Pending Machines (raw frames)", () => {
    runAsSteps();

    let lab: CreatedMachine;

    it("accepts a different serial on a bound token as a mismatch, holding its hardware as a Pending Machine", async () => {
      lab = await boundMachine("Mismatch lab", "10101", "00:00:5E:00:53:20");
      const raw = await connect(helloWith(lab.token, { machine: de1Pro("10102"), connectionId: "00:00:5E:00:53:21" }));
      expectWelcomed(raw);

      const [pending] = await api.pendingMachines();
      expect(pending).toEqual({
        id: expect.any(String),
        model: "DE1Pro",
        serial: "10102",
        firstSeenAt: expect.any(String),
        lastSeenAt: expect.any(String),
        dismissed: false,
        mismatchedMachines: [{ id: lab.machine.id, name: "Mismatch lab" }],
      });
      // Read on its own, as the Machine's page reads it, it is the same.
      const one = await api.call("GET", `/pending-machines/${pending!.id}`);
      expect(one.status).toBe(200);
      expect(await one.json()).toEqual({ pendingMachine: pending });
      expect(await api.machineNamed("Mismatch lab")).toMatchObject({
        // The token stays bound to its own hardware.
        model: "DE1Pro",
        serial: "10101",
        identification: "mismatch",
        mismatch: { model: "DE1Pro", serial: "10102", pendingMachineId: pending!.id, machine: null },
        // The other hardware's connection id is not this Machine's.
        aliases: ["00:00:5E:00:53:20"],
        online: true,
      });
    });

    it("resolves the mismatch by creating a machine entry for the hardware, which is issued its own token", async () => {
      const [pending] = await api.pendingMachines();
      const response = await api.call("POST", `/pending-machines/${pending!.id}/machine`, { name: "Mismatch lab two" });
      expect(response.status).toBe(201);
      const created = await api.issued(response);
      expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(created.serverUrl).toBe(server.url);
      expect(created.machine).toMatchObject({ name: "Mismatch lab two", model: "DE1Pro", serial: "10102", identification: "identified" });

      expect(await api.pendingMachines()).toEqual([]);
      // The tablet still uses the old token: its hardware now has a Machine of its own.
      expect((await api.machineNamed("Mismatch lab"))!.mismatch).toEqual({
        model: "DE1Pro",
        serial: "10102",
        pendingMachineId: null,
        machine: { id: created.machine.id, name: "Mismatch lab two" },
      });

      const raw = await connect(helloWith(created.token, { machine: de1Pro("10102"), connectionId: "00:00:5E:00:53:21" }));
      expectWelcomed(raw);
      expect(await api.machineNamed("Mismatch lab two")).toMatchObject({ identification: "identified", aliases: ["00:00:5E:00:53:21"] });
    });

    it("treats the same serial on another model as other hardware", async () => {
      const raw = await connect(helloWith(lab.token, { machine: { model: "DE1XL", serial: "10101" } }));
      expectWelcomed(raw);
      expect(await api.machineNamed("Mismatch lab")).toMatchObject({
        model: "DE1Pro",
        serial: "10101",
        identification: "mismatch",
        mismatch: { model: "DE1XL", serial: "10101", machine: null },
      });
      expect(await api.pendingMachines()).toMatchObject([{ model: "DE1XL", serial: "10101", dismissed: false }]);
    });

    it("dismissal survives token rotation for the reporting Machine but allows another Machine to report the hardware", async () => {
      const live = await connect(helloWith(lab.token, { machine: { model: "DE1XL", serial: "10101" } }));
      expectWelcomed(live);
      const [pending] = await api.pendingMachines();
      const response = await api.call("POST", `/pending-machines/${pending!.id}/dismiss`);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { pendingMachine: unknown }).pendingMachine).toMatchObject({
        dismissed: true,
        mismatchedMachines: [{ name: "Mismatch lab" }],
      });

      expect(await expectRefusal(live, "hardware_dismissed")).toMatch(/dismissed DE1XL serial 10101/);
      const refused = await connect(helloWith(lab.token, { machine: { model: "DE1XL", serial: "10101" } }));
      expect(await expectRefusal(refused, "hardware_dismissed")).toMatch(/dismissed DE1XL serial 10101/);
      expect(await api.machineNamed("Mismatch lab")).toMatchObject({
        online: false,
        lastRefusal: { reason: expect.stringContaining("dismissed DE1XL serial 10101"), at: expect.any(String) },
      });
      // Dismissed Pending Machines are kept, so a machine entry can still be created for them.
      expect(await api.pendingMachines()).toMatchObject([{ id: pending!.id, dismissed: true }]);

      const reissued = await api.call("POST", `/machines/${lab.machine.id}/token`);
      expect(reissued.status).toBe(201);
      lab = await api.issued(reissued);
      const rotated = await connect(helloWith(lab.token, { machine: { model: "DE1XL", serial: "10101" } }));
      await expectRefusal(rotated, "hardware_dismissed");

      // A different Machine was not part of the dismissal; its mismatch is accepted and flagged.
      const other = await boundMachine("Other dismissal reporter", "10103", "00:00:5E:00:53:23");
      const later = await connect(helloWith(other.token, { machine: { model: "DE1XL", serial: "10101" } }));
      expectWelcomed(later);
      expect(await api.machineNamed("Other dismissal reporter")).toMatchObject({
        identification: "mismatch",
        mismatch: { model: "DE1XL", serial: "10101", pendingMachineId: pending!.id },
      });

      // The Machine's own hardware still connects with its new token, which clears the refusal.
      const own = await connect(helloWith(lab.token, { machine: de1Pro("10101"), connectionId: "00:00:5E:00:53:20" }));
      expectWelcomed(own);
      expect(await api.machineNamed("Mismatch lab")).toMatchObject({ identification: "identified", mismatch: null, lastRefusal: null });
    });

    it("flags an unbound token reporting another Machine's hardware as a mismatch, without binding it", async () => {
      const spare = await api.createMachine("Spare token");
      const raw = await connect(helloWith(spare.token, { machine: de1Pro("10101") }));
      expectWelcomed(raw);
      expect(await api.machineNamed("Spare token")).toMatchObject({
        model: null,
        serial: null,
        identification: "mismatch",
        mismatch: { model: "DE1Pro", serial: "10101", pendingMachineId: null, machine: { id: lab.machine.id, name: "Mismatch lab" } },
      });
    });

    it("refuses Pending Machine actions on unknown ids and duplicate names", async () => {
      expect((await api.call("GET", "/pending-machines/not-an-id")).status).toBe(404);
      expect((await api.call("GET", "/pending-machines/00000000-0000-7000-8000-000000000000")).status).toBe(404);
      expect((await api.call("POST", "/pending-machines/not-an-id/dismiss")).status).toBe(404);
      expect((await api.call("POST", "/pending-machines/00000000-0000-7000-8000-000000000000/machine", { name: "X" })).status).toBe(404);
      const [pending] = await api.pendingMachines();
      const duplicate = await api.call("POST", `/pending-machines/${pending!.id}/machine`, { name: "Mismatch lab" });
      expect(duplicate.status).toBe(409);
    });
  });

  describe("Unidentified Machines", () => {
    runAsSteps();

    let old: CreatedMachine;
    let tablet: SimulatedTablet;

    it("lists a machine reporting serial 0 as an Unidentified Machine that stays connected, never bound to that serial", async () => {
      old = await api.createMachine("Old DE1");
      tablet = loadTablet(settingsFor(old), { api: derivedDe1Pro({ model: "DE1", serial: "0" }) });

      const machine = await api.waitForMachine("Old DE1", (candidate) => candidate.online && candidate.identification === "unidentified");
      expect(machine).toMatchObject({
        model: null,
        serial: null,
        identification: "unidentified",
        reported: { model: "DE1", serial: "0" },
        mismatch: null,
        aliases: [FIXTURE_CONNECTION_ID],
      });
      await new Promise((resolve) => setTimeout(resolve, HEARTBEAT_SECONDS * 4000));
      expect(await api.machineNamed("Old DE1")).toMatchObject({ online: true, identification: "unidentified" });
      expect(tablet.logs.filter((log) => log.startsWith("Disconnected") || log.includes("Reconnecting"))).toEqual([]);
      expect(await api.pendingMachines()).not.toContainEqual(expect.objectContaining({ serial: "0" }));
    });

    it("needs a real model and serial entered by hand", async () => {
      const path = `/machines/${old.machine.id}/hardware`;
      const zero = await api.call("PUT", path, { model: "DE1", serial: "0" });
      expect(zero.status).toBe(400);
      expect(((await zero.json()) as { message: string[] }).message).toEqual([
        "Enter the machine's serial number; 0 is what a machine without one reports",
      ]);
      const unknown = await api.call("PUT", path, { model: "Espresso 3000", serial: "10201" });
      expect(unknown.status).toBe(400);
      // The models to choose from, as Decaid names them.
      const { models } = (await (await api.call("GET", "/machines/models")).json()) as { models: string[] };
      expect(models).toEqual(["DE1", "DE1Plus", "DE1Pro", "DE1XL", "DE1Cafe", "DE1XXL", "DE1XXXL", "Bengle"]);
      expect((await api.call("PUT", path, { model: "DE1Pro", serial: "10101" })).status).toBe(409);
      expect(await api.machineNamed("Old DE1")).toMatchObject({ identification: "unidentified", model: null });
    });

    it("becomes identified when an Admin enters its model and serial, and stays identified when its tablet reconnects", async () => {
      const response = await api.call("PUT", `/machines/${old.machine.id}/hardware`, { model: "DE1", serial: "10201" });
      expect(response.status).toBe(200);
      expect(((await response.json()) as { machine: MachineView }).machine).toMatchObject({
        model: "DE1",
        serial: "10201",
        identification: "identified",
        aliases: [FIXTURE_CONNECTION_ID],
      });

      // The machine still reports serial 0; its known connection id recognises it.
      tablet.dropConnections();
      await tablet.waitForLogs(/^Connected to /, 2);
      await api.waitForMachine("Old DE1", (machine) => machine.online);
      expect(await api.machineNamed("Old DE1")).toMatchObject({ model: "DE1", serial: "10201", identification: "identified" });

      // Only an Unidentified Machine's hardware is entered by hand.
      expect((await api.call("PUT", `/machines/${old.machine.id}/hardware`, { model: "DE1", serial: "10202" })).status).toBe(409);
      await tablet.unload();
    });

    it("can have its hardware entered while its tablet starts before its machine", async () => {
      const morning = await api.createMachine("Old DE1 at dawn");
      const raw = await connect(helloWith(morning.token, { machine: { model: "DE1", serial: "0" }, connectionId: "00:00:5E:00:53:28" }));
      expectWelcomed(raw);
      await raw.close();
      // The next morning the tablet connects before the machine is switched on.
      const early = await connect(helloWith(morning.token, { connectionId: "00:00:5E:00:53:28" }));
      expectWelcomed(early);
      expect(await api.machineNamed("Old DE1 at dawn")).toMatchObject({ identification: "hardwareNotReported", model: null });

      const response = await api.call("PUT", `/machines/${morning.machine.id}/hardware`, { model: "DE1", serial: "10211" });
      expect(response.status).toBe(200);
      expect(((await response.json()) as { machine: MachineView }).machine).toMatchObject({
        identification: "identified",
        model: "DE1",
        serial: "10211",
        aliases: ["00:00:5E:00:53:28"],
      });
    });

    it("remembers only the connection id that reported serial 0 when its hardware is entered", async () => {
      const shared = await api.createMachine("Old DE1 with two tablets");
      const zero = await connect(helloWith(shared.token, { machine: { model: "DE1", serial: "0" }, connectionId: "00:00:5E:00:53:2A" }));
      expectWelcomed(zero);
      await zero.close();
      // Another tablet, whose machine is off, connects with the same token.
      const other = await connect(helloWith(shared.token, { connectionId: "00:00:5E:00:53:2B" }));
      expectWelcomed(other);

      const response = await api.call("PUT", `/machines/${shared.machine.id}/hardware`, { model: "DE1", serial: "10212" });
      expect(response.status).toBe(200);
      expect(((await response.json()) as { machine: MachineView }).machine).toMatchObject({
        identification: "identified",
        aliases: ["00:00:5E:00:53:2A"],
      });
    });

    it("is flagged again when its token reports serial 0 from an unknown connection id", async () => {
      const raw = await connect(helloWith(old.token, { machine: { model: "DE1", serial: "0" }, connectionId: "00:00:5E:00:53:29" }));
      expectWelcomed(raw);
      expect(await api.machineNamed("Old DE1")).toMatchObject({
        model: "DE1",
        serial: "10201",
        identification: "unidentified",
        aliases: [FIXTURE_CONNECTION_ID],
      });
    });
  });

  describe("tokens", () => {
    it("reissuing a token closes the connection using the old one, which can no longer connect", async () => {
      const created = await api.createMachine("Reissued");
      const tablet = loadTablet(settingsFor(created));
      await api.waitForMachine("Reissued", (machine) => machine.online);

      const response = await api.call("POST", `/machines/${created.machine.id}/token`);
      expect(response.status).toBe(201);
      const reissued = await api.issued(response);
      expect(reissued.token).not.toBe(created.token);
      expect(reissued.serverUrl).toBe(server.url);

      await tablet.waitForLog(/^The server refused the token\./);
      await api.waitForMachine("Reissued", (machine) => !machine.online);
      const old = await connect(helloWith(created.token, { machine: de1Pro("10001") }));
      expect(await expectRefusal(old, "bad_token")).toMatch(/replaced by a newer one/);
      // The Machine's page says why its tablet cannot connect.
      expect((await api.machineNamed("Reissued"))!.lastRefusal?.reason).toMatch(/token that was replaced/);

      const fresh = loadTablet(settingsFor(reissued));
      await api.waitForMachine("Reissued", (machine) => machine.online);
      await fresh.unload();
    });

    it("refuses to reissue or identify an unknown Machine", async () => {
      expect((await api.call("POST", "/machines/00000000-0000-7000-8000-000000000000/token")).status).toBe(404);
      expect((await api.call("PUT", "/machines/nope/hardware", { model: "DE1", serial: "1" })).status).toBe(404);
    });
  });

  describe("protocol and Decaid versions", () => {
    it("refuses a too-old plugin and shows the reason on its token's Machine", async () => {
      const created = await api.createMachine("Old plugin");
      const raw = await RawConnection.open(server.url);
      connections.push(raw);
      raw.send({ type: "hello", protocolVersion: 0, token: created.token });
      expect(await expectRefusal(raw, "plugin_too_old")).toMatch(/update the plugin/);

      expect((await api.machineNamed("Old plugin"))!.lastRefusal).toEqual({
        reason: expect.stringContaining("update the plugin"),
        at: expect.any(String),
      });
      const response = await api.call("GET", `/machines/${created.machine.id}`);
      expect(((await response.json()) as { machine: MachineView }).machine.lastRefusal?.reason).toMatch(/update the plugin/);
    });

    it("shows a plugin newer than the server on its Machine too", async () => {
      const created = await api.createMachine("New plugin");
      const raw = await RawConnection.open(server.url);
      connections.push(raw);
      raw.send(helloWith(created.token, { protocolVersion: 99 }));
      await expectRefusal(raw, "protocol_error");
      expect((await api.machineNamed("New plugin"))!.lastRefusal?.reason).toMatch(/update the server/);
    });

    it("refuses a tablet on a Decaid older than 0.9.3, whose plugin stops, and shows why on its Machine", async () => {
      const created = await api.createMachine("Old Decaid");
      // The fixture's responses, as Decaid 0.9.2, the minimum before 0.9.3, reported its version (simulated-devices-v0.9.2/info.json).
      const tablet = loadTablet(settingsFor(created), { api: derivedDe1Pro({ decaidVersion: "0.9.2+3191" }) });
      const reason = "This tablet runs Decaid 0.9.2, but this server needs 0.9.3 or newer: update Decaid";
      await tablet.waitForLog(/^The server needs a newer version of Decaid\. Update Decaid on this tablet\.$/);
      expect(tablet.logs).toContain(`The server reported decaid too old: ${reason}`);
      expect(await api.machineNamed("Old Decaid")).toMatchObject({
        online: false,
        identification: "hardwareNotReported",
        decaidVersion: null,
        lastRefusal: { reason, at: expect.any(String) },
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(tablet.logs.filter((log) => log.startsWith("Disconnected"))).toEqual([]);
    });

    it("refuses a hello reporting a model, serial or connection id longer than the server can index, writing nothing for it", async () => {
      const created = await boundMachine("Long hardware", "12001", "00:00:5E:00:53:B0");
      const [machineBefore, pendingBefore] = await Promise.all([api.machineNamed("Long hardware"), api.pendingMachines()]);
      const tooLong = "9".repeat(MAX_HARDWARE_LENGTH + 1);
      for (const [reported, field] of [
        [{ machine: de1Pro(tooLong) }, "machine.serial"],
        [{ machine: { ...de1Pro("12002"), model: tooLong } }, "machine.model"],
        [{ machine: de1Pro("12002"), connectionId: tooLong }, "connectionId"],
      ] as const) {
        const raw = await connect(helloWith(created.token, reported));
        expect(await expectRefusal(raw, "protocol_error")).toBe(`hello.${field} must be at most ${MAX_HARDWARE_LENGTH} characters`);
      }
      // No Pending Machine, alias or refusal: the Machine is as it was.
      expect(await api.machineNamed("Long hardware")).toEqual(machineBefore);
      expect(await api.pendingMachines()).toEqual(pendingBefore);
    });

    it("never lets an invalid token change any Machine's status", async () => {
      // Refusals only: a Machine that disconnected moments ago may still be having its last-seen time recorded.
      const refusals = async () => (await api.machines()).map(({ name, lastRefusal }) => ({ name, lastRefusal }));
      const before = await refusals();
      for (const token of ["not-a-token-this-server-issued", api.tokens[0]!.slice(1)]) {
        const raw = await RawConnection.open(server.url);
        connections.push(raw);
        raw.send({ type: "hello", protocolVersion: 0, token });
        await expectRefusal(raw, "plugin_too_old");
      }
      expect(await refusals()).toEqual(before);
    });
  });

  describe("a simulated tablet whose machine is disconnected", () => {
    runAsSteps();

    let home: CreatedMachine;
    const homeApi = (connectionId?: string) => derivedDe1Pro({ serial: "10501", connectionId });

    it("binds while its machine is connected", async () => {
      home = await api.createMachine("Home");
      const tablet = loadTablet(settingsFor(home), { api: homeApi() });
      await api.waitForMachine("Home", (machine) => machine.online && machine.identification === "identified");
      await tablet.unload();
      await api.waitForMachine("Home", (machine) => !machine.online);
    });

    it("is identified by its known connection id while its machine is off", async () => {
      const tablet = loadTablet(settingsFor(home), { machineConnected: false, api: homeApi() });
      const machine = await api.waitForMachine("Home", (candidate) => candidate.online);
      expect(machine).toMatchObject({ identification: "identified", model: "DE1Pro", serial: "10501", mismatch: null });
      await tablet.unload();
      await api.waitForMachine("Home", (candidate) => !candidate.online);
    });

    it("shows hardware not yet reported from an unknown connection id, then reconnects and is identified once the machine connects", async () => {
      // A new tablet, reaching the same machine over another connection id.
      const tablet = loadTablet(settingsFor(home), { machineConnected: false, api: homeApi("00:00:5E:00:53:31") });
      const early = await api.waitForMachine("Home", (machine) => machine.online);
      expect(early).toMatchObject({ identification: "hardwareNotReported", model: "DE1Pro", serial: "10501", mismatch: null });

      tablet.connectMachine();
      await tablet.waitForLog(/^The machine reports its hardware now\. Reconnecting to tell the server\.$/);
      await api.waitForMachine("Home", (machine) => machine.online && machine.identification === "identified");
      expect(await api.machineNamed("Home")).toMatchObject({
        model: "DE1Pro",
        serial: "10501",
        aliases: [FIXTURE_CONNECTION_ID, "00:00:5E:00:53:31"],
      });
      await tablet.unload();
      await api.waitForMachine("Home", (machine) => !machine.online);
    });

    it("reconnects as a mismatch when the machine that connects is other hardware", async () => {
      const tablet = loadTablet(settingsFor(home), {
        machineConnected: false,
        api: derivedDe1Pro({ serial: "10301", connectionId: "00:00:5E:00:53:32" }),
      });
      expect(await api.waitForMachine("Home", (machine) => machine.online)).toMatchObject({ identification: "hardwareNotReported" });

      tablet.connectMachine();
      const mismatched = await api.waitForMachine("Home", (machine) => machine.online && machine.identification === "mismatch");
      expect(mismatched).toMatchObject({ model: "DE1Pro", serial: "10501", mismatch: { model: "DE1Pro", serial: "10301" } });
      await tablet.unload();
      await api.waitForMachine("Home", (machine) => !machine.online);
    });
  });

  describe("a simulated tablet whose machine changes", () => {
    runAsSteps();

    let cafe: CreatedMachine;
    let tablet: SimulatedTablet;

    it("notices different hardware by polling, and reconnects as a mismatch", async () => {
      cafe = await api.createMachine("Cafe");
      // 25 times faster: the 5 s poll runs every 200 ms.
      tablet = loadTablet({ ...settingsFor(cafe), PollSeconds: 5 }, { api: derivedDe1Pro({ serial: "10401" }), timeScale: 25 });
      await api.waitForMachine("Cafe", (machine) => machine.online && machine.identification === "identified");

      // No state update is delivered: the poll finds the change.
      tablet.serve(derivedDe1Pro({ serial: "10402" }));
      await tablet.waitForLog(/^The machine reports different hardware\. Reconnecting to tell the server\.$/);
      expect(await api.waitForMachine("Cafe", (machine) => machine.identification === "mismatch")).toMatchObject({
        model: "DE1Pro",
        serial: "10401",
        mismatch: { serial: "10402" },
      });
      await api.waitForMachine("Cafe", (machine) => machine.online);
    });

    it("stops connecting when an Admin dismisses that hardware, and connects again once the machine reports other hardware", async () => {
      const pending = (await api.pendingMachines()).find((candidate) => candidate.serial === "10402")!;
      expect((await api.call("POST", `/pending-machines/${pending.id}/dismiss`)).status).toBe(200);

      await tablet.waitForLog(/^The server refused this machine's hardware for this Machine's token\./);
      await api.waitForMachine("Cafe", (machine) => !machine.online);
      // Polls keep finding the dismissed hardware, and nothing reconnects.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(tablet.logs.filter((log) => log.startsWith("Connected to "))).toHaveLength(2);
      expect(await api.machineNamed("Cafe")).toMatchObject({ online: false, lastRefusal: { reason: expect.stringContaining("10402") } });

      tablet.serve(derivedDe1Pro({ serial: "10401" }));
      await tablet.waitForLog(/^The machine reports other hardware than the server refused\. Connecting\.$/);
      await api.waitForMachine("Cafe", (machine) => machine.online && machine.identification === "identified");
      expect(await api.machineNamed("Cafe")).toMatchObject({ lastRefusal: null });
      await tablet.unload();
    });

    it("polls the machine no more often than every 5 s, however short the poll interval set", async () => {
      const created = await api.createMachine("Impatient");
      const impatient = loadTablet({ ...settingsFor(created), PollSeconds: 0.01 }, { api: derivedDe1Pro({ serial: "10411" }) });
      await api.waitForMachine("Impatient", (machine) => machine.online);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // Only the read for its hello.
      expect(impatient.requests.filter((route) => route === "/machine/info")).toHaveLength(1);
      await impatient.unload();
    });
  });

  describe("at the same time (raw frames)", () => {
    /**
     * Decides concurrent work in the order given: holds a row with `lock`,
     * starts each step once the ones before it wait for a lock, then lets them
     * go. Steps waiting for the same row are granted it in the order they
     * asked for it.
     */
    async function inOrder(lock: string, values: unknown[], steps: (() => void)[]): Promise<void> {
      const database = await server.connectDatabase();
      try {
        await database.query("BEGIN");
        await database.query(lock, values);
        for (const [index, step] of steps.entries()) {
          step();
          await waitForLockWaits(server, { count: index + 1 });
        }
        await database.query("COMMIT");
      } finally {
        await database.end();
      }
    }
    const holdMachine = "SELECT 1 FROM machines WHERE id = $1 FOR UPDATE";
    /** A raw connection, opened but sent nothing yet. */
    const opened = async () => {
      const raw = await RawConnection.open(server.url);
      connections.push(raw);
      return raw;
    };
    /** A Machine bound to DE1Pro `bound` whose token's last hello reported `other`, with no connection open. */
    const mismatched = async (name: string, bound: string, other: string, connectionId: string) => {
      const lab = await boundMachine(name, bound, connectionId);
      const first = await connect(helloWith(lab.token, { machine: de1Pro(other) }));
      expectWelcomed(first);
      await first.close();
      await api.waitForMachine(name, (machine) => !machine.online);
      const pending = (await api.pendingMachines()).find((candidate) => candidate.serial === other)!;
      return { lab, pending };
    };

    it("binds a token to the hardware of the first of two simultaneous connections, and the other is a mismatch", async () => {
      const created = await api.createMachine("First of two");
      const [a, b] = [await opened(), await opened()];
      // Both wait for the Machine, and the first to ask is decided first.
      await inOrder(holdMachine, [created.machine.id], [
        () => a.send(helloWith(created.token, { machine: de1Pro("10601"), connectionId: "00:00:5E:00:53:60" })),
        () => b.send(helloWith(created.token, { machine: de1Pro("10602"), connectionId: "00:00:5E:00:53:70" })),
      ]);
      await Promise.all([a.message(0), b.message(0)]);
      expect(await api.machineNamed("First of two")).toMatchObject({
        model: "DE1Pro",
        serial: "10601",
        identification: "mismatch",
        mismatch: { serial: "10602" },
        aliases: ["00:00:5E:00:53:60"],
      });
    });

    it("leaves only the last of two simultaneous reissued tokens valid", async () => {
      const created = await api.createMachine("Reissued twice");
      const reissues: Promise<Response>[] = [];
      const reissue = () => reissues.push(api.call("POST", `/machines/${created.machine.id}/token`));
      await inOrder(holdMachine, [created.machine.id], [reissue, reissue]);
      const tokens = [created.token];
      for (const response of await Promise.all(reissues)) {
        expect(response.status).toBe(201);
        tokens.push((await api.issued(response)).token);
      }

      const answers = [];
      for (const token of tokens) {
        const raw = await connect(helloWith(token, { machine: de1Pro("10701") }));
        answers.push((raw.messages[0] as { type: string; code?: string }).code ?? "welcome");
        await raw.close();
      }
      expect(answers).toEqual(["bad_token", "bad_token", "welcome"]);
    });

    it("closes a connection whose hello is decided before or after its token is reissued", async () => {
      for (const helloFirst of [true, false]) {
        const name = `Reissued mid-hello, hello ${helloFirst ? "first" : "second"}`;
        const created = await api.createMachine(name);
        const raw = await opened();
        let reissued: Promise<Response> | undefined;
        const hello = () => raw.send(helloWith(created.token, { machine: de1Pro(helloFirst ? "10801" : "10802") }));
        const reissue = () => void (reissued = api.call("POST", `/machines/${created.machine.id}/token`));
        await inOrder(holdMachine, [created.machine.id], helloFirst ? [hello, reissue] : [reissue, hello]);
        const response = await reissued!;
        expect(response.status).toBe(201);
        await api.issued(response);

        // Accepted, binding its hardware, then closed once the reissue commits (perhaps before its welcome
        // was sent); or refused, its token already replaced.
        await expectRefusal(raw, "bad_token");
        const machine = await api.waitForMachine(name, (candidate) => !candidate.online);
        if (helloFirst) expect(machine).toMatchObject({ serial: "10801", identification: "identified" });
        else expect(machine).toMatchObject({ serial: null, lastRefusal: { reason: expect.stringContaining("replaced") } });
      }
    });

    it("refuses a tablet reporting a Pending Machine's hardware as it is dismissed, whichever is decided first", async () => {
      for (const helloFirst of [true, false]) {
        const name = `Dismissed mid-hello, hello ${helloFirst ? "first" : "second"}`;
        const other = helloFirst ? "11001" : "11011";
        const { lab, pending } = await mismatched(name, helloFirst ? "11000" : "11010", other, helloFirst ? "00:00:5E:00:53:80" : "00:00:5E:00:53:81");
        const again = await opened();
        let dismissed: Promise<Response> | undefined;
        // The hello takes the hardware's lock, then waits for the Machine; the dismissal takes the hardware's
        // lock, then waits for the Machine that reported it.
        // A connection id of its own, which only an accepted hello records.
        const connectionId = "00:00:5E:00:53:8F";
        const hello = () => again.send(helloWith(lab.token, { machine: de1Pro(other), connectionId }));
        const dismiss = () => void (dismissed = api.call("POST", `/pending-machines/${pending.id}/dismiss`));
        await inOrder(holdMachine, [lab.machine.id], helloFirst ? [hello, dismiss] : [dismiss, hello]);
        expect((await dismissed!).status).toBe(200);

        // Accepted, then closed once the dismissal commits (perhaps before its welcome was sent); or refused at hello.
        await expectRefusal(again, "hardware_dismissed");
        const machine = (await api.machineNamed(name))!;
        expect(machine).toMatchObject({ lastRefusal: { reason: expect.stringContaining(other) } });
        expect(machine.connectionId === connectionId).toBe(helloFirst);
      }
    });

    it("leaves no Pending Machine behind when a machine entry is created for it while a tablet reports it", async () => {
      for (const helloFirst of [true, false]) {
        const name = `Adopted mid-hello, hello ${helloFirst ? "first" : "second"}`;
        const other = helloFirst ? "11101" : "11111";
        const { lab, pending } = await mismatched(name, helloFirst ? "11100" : "11110", other, helloFirst ? "00:00:5E:00:53:90" : "00:00:5E:00:53:91");
        const entryName = `Adopted, hello ${helloFirst ? "first" : "second"}`;
        const again = await opened();
        let entry: Promise<Response> | undefined;
        const hello = () => again.send(helloWith(lab.token, { machine: de1Pro(other) }));
        const create = () => void (entry = api.call("POST", `/pending-machines/${pending.id}/machine`, { name: entryName }));
        if (helloFirst) {
          // The hello takes the hardware's lock, then waits for the Machine; the entry waits for the hardware's lock.
          await inOrder(holdMachine, [lab.machine.id], [hello, create]);
        } else {
          // The entry takes the hardware's lock, then waits to remove the Pending Machine; the hello waits for the hardware's lock.
          await inOrder("SELECT 1 FROM pending_machines WHERE id = $1 FOR UPDATE", [pending.id], [create, hello]);
        }
        const created = await entry!;
        expect(created.status).toBe(201);
        await api.issued(created);
        await again.message(0);
        expectWelcomed(again);

        expect((await api.pendingMachines()).filter((candidate) => candidate.serial === other)).toEqual([]);
        expect((await api.machineNamed(name))!.mismatch).toMatchObject({ pendingMachineId: null, machine: { name: entryName } });
      }
    });

    it("refuses a machine entry for a Pending Machine whose hardware a hello binds while the entry waits", async () => {
      const lab = await boundMachine("Contested", "11200", "00:00:5E:00:53:A0");
      const other = de1Pro("11201");
      expectWelcomed(await connect(helloWith(lab.token, { machine: other })));
      const pending = (await api.pendingMachines()).find((candidate) => candidate.serial === other.serial)!;
      const spare = await api.createMachine("Contested spare");

      const binding = await RawConnection.open(server.url);
      connections.push(binding);
      const database = await server.connectDatabase();
      let entry: Promise<Response> | undefined;
      try {
        // The hello takes the hardware's lock, then waits for the spare Machine's row, held here.
        await database.query("BEGIN");
        await database.query("SELECT 1 FROM machines WHERE id = $1 FOR UPDATE", [spare.machine.id]);
        binding.send(helloWith(spare.token, { machine: other }));
        await waitForLockWaits(server);
        // The machine entry waits for the hardware's lock.
        entry = api.call("POST", `/pending-machines/${pending.id}/machine`, { name: "Contested entry" });
        await waitForLockWaits(server, { advisory: true });
        await database.query("COMMIT");
      } finally {
        await database.end();
      }

      await binding.message(0);
      expectWelcomed(binding);
      // The hello bound the hardware, which took the Pending Machine away.
      expect((await entry!).status).toBe(404);
      expect(await api.machineNamed("Contested spare")).toMatchObject({ identification: "identified", serial: other.serial });
      expect((await api.machineNamed("Contested"))!.mismatch).toMatchObject({ pendingMachineId: null, machine: { name: "Contested spare" } });
      expect(await api.machineNamed("Contested entry")).toBeUndefined();
    });

    it("makes a hello reporting hardware a machine entry is being created for a mismatch, once the entry has it", async () => {
      const lab = await boundMachine("Contested later", "11210", "00:00:5E:00:53:A1");
      const other = de1Pro("11211");
      expectWelcomed(await connect(helloWith(lab.token, { machine: other })));
      const pending = (await api.pendingMachines()).find((candidate) => candidate.serial === other.serial)!;
      const spare = await api.createMachine("Contested later spare");

      const binding = await RawConnection.open(server.url);
      connections.push(binding);
      const database = await server.connectDatabase();
      let entry: Promise<Response> | undefined;
      try {
        // The machine entry takes the hardware's lock, then waits to remove the Pending Machine, whose row is held here.
        await database.query("BEGIN");
        await database.query("SELECT 1 FROM pending_machines WHERE id = $1 FOR UPDATE", [pending.id]);
        entry = api.call("POST", `/pending-machines/${pending.id}/machine`, { name: "Contested later entry" });
        await waitForLockWaits(server);
        // The hello waits for the hardware's lock.
        binding.send(helloWith(spare.token, { machine: other }));
        await waitForLockWaits(server, { advisory: true });
        await database.query("COMMIT");
      } finally {
        await database.end();
      }

      const created = await entry!;
      expect(created.status).toBe(201);
      const { machine } = await api.issued(created);
      await binding.message(0);
      expectWelcomed(binding);
      // The hardware is the entry's, so the spare Machine's tablet reports another Machine's hardware.
      expect(await api.machineNamed("Contested later spare")).toMatchObject({
        model: null,
        serial: null,
        identification: "mismatch",
        mismatch: { serial: other.serial, pendingMachineId: null, machine: { id: machine.id, name: "Contested later entry" } },
      });
    });

    it("refuses a hello with a replaced token, decided before or after the connection using the new token, and leaves that connection alone", async () => {
      for (const currentFirst of [true, false]) {
        const name = `Revoked and current, current ${currentFirst ? "first" : "second"}`;
        const created = await api.createMachine(name);
        const reissued = await api.issued(await api.call("POST", `/machines/${created.machine.id}/token`));
        const hardware = de1Pro(currentFirst ? "10901" : "10911");
        const [revoked, current] = [await opened(), await opened()];
        // Each takes the hardware's lock, then the Machine's: the first waits for the Machine, the second for the hardware.
        const send = (raw: RawConnection, token: string) => () => raw.send(helloWith(token, { machine: hardware }));
        const steps = [send(current, reissued.token), send(revoked, created.token)];
        await inOrder(holdMachine, [created.machine.id], currentFirst ? steps : steps.reverse());

        await expectRefusal(revoked, "bad_token");
        expect(await current.message(0)).toMatchObject({ type: "welcome" });
        expect(await api.machineNamed(name)).toMatchObject({ online: true, identification: "identified" });
        // A heartbeat answered and nothing else: the refusal closed nothing of the current connection's. Binding the
        // hardware notifies a Library change. Heard after this connection's writer starts, it wakes the writer, whose first
        // look tells the tablet that its Machine, in no Location, takes part nowhere: a captureOnly notice, before or after
        // the heartbeat's answer. Heard before, it wakes no writer and nothing is sent (#754).
        current.send({ type: "heartbeat" });
        const notice = (message: unknown) => (message as { type: string }).type === "captureOnly";
        const others = () => current.messages.filter((message) => !notice(message));
        await expect.poll(others, { timeout: 15_000 }).toHaveLength(2);
        expect(others()).toEqual([expect.objectContaining({ type: "welcome" }), { type: "heartbeat" }]);
        expect([[], [{ type: "captureOnly", captureOnly: true }]]).toContainEqual(current.messages.filter(notice));
      }
    });
  });
});
