import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type LocationView, acceptInvite, admin, signIn } from "./support/admin-api.js";
import { runAsSteps } from "./support/steps.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Whether Questions are in use (#779), as the session tells the management
// interface, whose main nav shows Questions only then: the server has a key
// for the model provider and at least one Location answers Questions. Two
// instances on one database, one with a key, made up as nothing here asks a
// Question, and one without, for all four combinations, read by an Admin,
// Staff and a Viewer, from reading the session and from signing in.

interface Session {
  account: { email: string };
  questionsInUse: boolean;
}

describe("Questions in use", () => {
  runAsSteps();
  let keyed: TestServer;
  let keyless: TestServer;
  let api: AdminApi;
  let lab: LocationView;
  let uptown: LocationView;
  /** Each account's session cookie, which either instance takes. */
  const cookies: Record<"admin" | "staff" | "viewer", string> = { admin: "", staff: "", viewer: "" };

  beforeAll(async () => {
    keyed = await startTestServer({ env: { ANTHROPIC_API_KEY: "a-made-up-key-no-provider-knows" } });
    keyless = await startTestServer({ sharing: keyed });
    api = await AdminApi.setUp(keyed.url);
    cookies.admin = await signIn(keyed.url, admin);
    lab = await api.createLocation("Lab", "America/Chicago");
    uptown = await api.createLocation("Uptown", "America/Chicago");
    cookies.staff = await acceptInvite(keyed.url, (await api.invite("sam@example.com", "staff", [lab.id])).link, { name: "Sam Staff", password: "staff password 1" });
    cookies.viewer = await acceptInvite(keyed.url, (await api.invite("val@example.com", "viewer")).link, { name: "Val Viewer", password: "viewer password 1" });
  });
  afterAll(() => keyed?.stop());

  /** Whether each account's session, read on the instance given, says Questions are in use. */
  async function inUseAt(server: TestServer): Promise<Record<keyof typeof cookies, boolean>> {
    const read = async (cookie: string) => {
      const response = await fetch(`${server.url}/api/session`, { headers: { Cookie: cookie } });
      expect(response.status).toBe(200);
      return ((await response.json()) as Session).questionsInUse;
    };
    return { admin: await read(cookies.admin), staff: await read(cookies.staff), viewer: await read(cookies.viewer) };
  }

  const everyone = (inUse: boolean) => ({ admin: inUse, staff: inUse, viewer: inUse });

  it("with a key and no Location answering Questions, they are not in use, nor without a key", async () => {
    expect(await inUseAt(keyed)).toEqual(everyone(false));
    expect(await inUseAt(keyless)).toEqual(everyone(false));
  });

  it("with a key and a Location switched on, they are in use for every account; without a key, they are not", async () => {
    await api.send("PATCH", `/locations/${lab.id}`, { answersQuestions: true });
    expect(await inUseAt(keyed)).toEqual(everyone(true));
    expect(await inUseAt(keyless)).toEqual(everyone(false));
  });

  it("are said by each route that signs someone in, as by reading the session", async () => {
    const signedIn = await fetch(`${keyed.url}/api/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(admin) });
    expect(await signedIn.json()).toEqual({ account: expect.objectContaining({ email: admin.email }), questionsInUse: true });
    const there = await fetch(`${keyless.url}/api/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(admin) });
    expect(await there.json()).toEqual({ account: expect.objectContaining({ email: admin.email }), questionsInUse: false });
    const accepted = await fetch(`${keyed.url}/api/invite-links/${new URL((await api.invite("vic@example.com", "viewer")).link).pathname.split("/").at(-1)}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Vic Viewer", password: "viewer password 2" }),
    });
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toEqual({ account: expect.objectContaining({ email: "vic@example.com" }), questionsInUse: true });
  });

  it("stay in use while one Location of two answers Questions, and stop once the last is switched off", async () => {
    await api.send("PATCH", `/locations/${uptown.id}`, { answersQuestions: true });
    await api.send("PATCH", `/locations/${lab.id}`, { answersQuestions: false });
    expect(await inUseAt(keyed)).toEqual(everyone(true));
    await api.send("PATCH", `/locations/${uptown.id}`, { answersQuestions: false });
    expect(await inUseAt(keyed)).toEqual(everyone(false));
    expect(await inUseAt(keyless)).toEqual(everyone(false));
  });
});
