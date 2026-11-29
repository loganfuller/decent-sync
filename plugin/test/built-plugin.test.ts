import { PROTOCOL_VERSION } from "@decent-sync/protocol";
import { parse } from "acorn";
import { describe, expect, it } from "vitest";
import { SimulatedTablet, declaredEndpoints, loadPlugin, readBuiltPlugin } from "../../server/test/support/simulated-tablet.js";

describe("the built plugin", () => {
  const { source, manifest } = readBuiltPlugin();

  it("is an ES2020 script with no module syntax", () => {
    expect(() => parse(source, { ecmaVersion: 2020, sourceType: "script" })).not.toThrow();
  });

  it("declares the server URL, the token (secure) and the poll interval as its only settings", () => {
    const settings = manifest.settings as Record<string, { type: string; secure?: boolean }>;
    expect(Object.keys(settings)).toEqual(["ServerUrl", "Token", "PollSeconds"]);
    expect(settings.ServerUrl).toMatchObject({ type: "string" });
    expect(settings.Token).toMatchObject({ type: "string", secure: true });
    expect(settings.PollSeconds).toMatchObject({ type: "number", default: 30 });
  });

  it("declares the permissions it uses, plugin storage for the tablet's id and emit for skins among them, and those for managing the Tablet's plugins and showing notices on it", () => {
    // Decaid installs an update that adds a permission only once someone approves it on the tablet: `manage.extensions`
    // (ADR-0034) and `notifications` (#540) came in one release, so that each Tablet approves once.
    expect(manifest.permissions).toEqual(["log", "api", "emit", "events.machine", "events.shots", "events.workflow", "network.websocket", "pluginStorage", "manage.extensions", "notifications"]);
    expect(manifest.description).toContain("Requires Decaid v0.9.3 or newer");
  });

  it("declares the endpoints a skin uses, each as Decaid reads one: Streamline's HTTP skin and WebSocket changed, and a Skin's HTTP status, shots, shot, reference, scan, ask, conversation, stop and page and WebSocket changes and answers", () => {
    expect(declaredEndpoints(manifest)).toEqual([
      { id: "skin", type: "http" },
      { id: "changed", type: "websocket" },
      { id: "status", type: "http" },
      { id: "changes", type: "websocket" },
      { id: "shots", type: "http" },
      { id: "shot", type: "http" },
      { id: "reference", type: "http" },
      { id: "scan", type: "http" },
      { id: "ask", type: "http" },
      { id: "answers", type: "websocket" },
      { id: "conversation", type: "http" },
      { id: "stop", type: "http" },
      { id: "page", type: "http" },
    ]);
  });

  it("returns from onLoad at once, leaving reading Decaid's API and plugin storage and connecting to timers", () => {
    const calls: string[] = [];
    const plugin = loadPlugin(source, String(manifest.id), {
      host: {
        log: () => {},
        transport: { open: () => calls.push("transport.open"), onEvent: () => {}, send: () => {}, close: () => {} },
        storage: () => calls.push("storage"),
        emit: () => calls.push("emit"),
      },
      fetch: () => {
        calls.push("fetch");
        return Promise.reject(new Error("No network"));
      },
      setTimeout: () => calls.push("setTimeout"),
      clearTimeout: () => {},
    });

    plugin.onLoad({ ServerUrl: "http://127.0.0.1:9", Token: "x" });
    expect(calls).toContain("setTimeout");
    expect(calls).not.toContain("fetch");
    expect(calls).not.toContain("storage");
    expect(calls).not.toContain("transport.open");
    expect(calls).not.toContain("emit");
  });

  it("loads in a simulated tablet, and tries to connect from its timer", async () => {
    const tablet = SimulatedTablet.load({ settings: { ServerUrl: "http://127.0.0.1:9", Token: "x" } });

    expect(tablet.plugin.version).toBe(manifest.version);
    expect(tablet.logs).toEqual([`Decent Sync ${manifest.version} loaded (protocol ${PROTOCOL_VERSION})`]);
    // Nothing listens on port 9, so the timer's connection attempt fails and backs off.
    await tablet.waitForLog(/^Disconnected: could not connect to ws:\/\/127\.0\.0\.1:9\/sync: .*Reconnecting in 1 s\.$/);
    await tablet.unload();
  });
});
