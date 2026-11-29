import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, acceptInvite } from "./support/admin-api.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Who may use each REST route, through the REST API. The routes are those the
// server maps at startup, read from its log, so a route added later is checked
// too. Every route requires a signed-in Admin unless marked @Public() or
// @AllowStaff() (server/src/accounts/guards.ts); these lists name the routes
// so marked. A Viewer's are worked out from Staff's: those that read, signing
// out and answering an app's request to connect. The MCP endpoint takes an
// access token instead. Files on each feature test what a route does once
// let through.

/** Routes anyone may use, signed in or not. */
const PUBLIC = [
  "GET /api/health",
  "GET /api/setup",
  "POST /api/setup",
  "POST /api/session",
  "GET /api/invite-links/:secret",
  "POST /api/invite-links/:secret/accept",
  "GET /api/password-reset-links/:secret",
  "POST /api/password-reset-links/:secret/redeem",
  "GET /api/oauth/authorize",
  "POST /api/oauth/token",
];

/**
 * The MCP endpoint, which an assistant reaches with its Connected App's access token rather than a session
 * (ADR-0026): public to SessionGuard, it refuses every request without such a token, signed in or not.
 */
const BEARER = ["ALL /api/mcp"];

/**
 * Routes Staff may use too: reading everything but other accounts, moving Machines between their Locations,
 * creating, editing, Archiving and restoring Beans, Bean Batches,
 * Grinders, Baskets and Tools, but never hard-deleting any, creating, editing, slotting, Archiving and restoring
 * Recipes at their Locations and choosing their Reference Shots, but never hard-deleting them, and seeing and
 * disconnecting their own Connected Apps.
 */
const STAFF = [
  "GET /api/session",
  "DELETE /api/session",
  "GET /api/beans",
  "POST /api/beans",
  "GET /api/beans/:id",
  "PATCH /api/beans/:id",
  "PUT /api/beans/:id/archived",
  "GET /api/beans/:id/history",
  "GET /api/bean-batches",
  "POST /api/bean-batches",
  "GET /api/bean-batches/:id",
  "PATCH /api/bean-batches/:id",
  "PUT /api/bean-batches/:id/archived",
  "PUT /api/bean-batches/:id/locations/:locationId",
  "POST /api/bean-batches/:id/moves",
  "GET /api/bean-batches/:id/history",
  "GET /api/locations/:id/bean-batches",
  "GET /api/grinders",
  "POST /api/grinders",
  "GET /api/grinders/:id",
  "PATCH /api/grinders/:id",
  "PUT /api/grinders/:id/archived",
  "GET /api/grinders/:id/history",
  "GET /api/profiles",
  "GET /api/profiles/:id",
  "PATCH /api/profiles/:id",
  "PUT /api/profiles/:id/locations/:locationId",
  "PUT /api/profiles/:id/archived",
  "GET /api/profiles/:id/history",
  "GET /api/profiles/:id/simulation",
  "GET /api/profiles/:id/versions",
  "GET /api/profiles/:id/recipes",
  "POST /api/profiles/:id/current",
  "POST /api/profiles/:id/return",
  "POST /api/profiles/:id/attach",
  "GET /api/drafts",
  "POST /api/drafts",
  "GET /api/drafts/:id",
  "PUT /api/drafts/:id",
  "DELETE /api/drafts/:id",
  "GET /api/drafts/:id/simulation",
  "POST /api/drafts/:id/publish",
  "GET /api/drafts/:id/trying",
  "PUT /api/drafts/:id/following",
  "DELETE /api/drafts/:id/following",
  "GET /api/drafts/:id/trials/:trialId",
  "GET /api/baskets",
  "POST /api/baskets",
  "GET /api/baskets/:id",
  "PATCH /api/baskets/:id",
  "PUT /api/baskets/:id/archived",
  "PUT /api/baskets/:id/locations/:locationId",
  "GET /api/baskets/:id/history",
  "GET /api/tools",
  "POST /api/tools",
  "GET /api/tools/:id",
  "PATCH /api/tools/:id",
  "PUT /api/tools/:id/archived",
  "PUT /api/tools/:id/locations/:locationId",
  "GET /api/tools/:id/history",
  "GET /api/locations/:id/recipes",
  "POST /api/recipes",
  "GET /api/recipes/:id",
  "PATCH /api/recipes/:id",
  "PUT /api/recipes/:id/slot",
  "PUT /api/recipes/:id/reference-shot",
  "PUT /api/recipes/:id/archived",
  "POST /api/recipes/:id/copies",
  "GET /api/recipes/:id/history",
  "GET /api/locations",
  "GET /api/time-zones",
  "GET /api/machines",
  "GET /api/machines/models",
  "GET /api/machines/:id",
  "POST /api/machines/:id/location-history",
  "GET /api/machines/:id/workflow",
  "GET /api/machines/:id/workflow-summary",
  "GET /api/machines/:id/workflow-events",
  "GET /api/machines/:id/machine-state-events",
  "GET /api/machines/:id/loaded-recipes",
  "GET /api/machines/:id/activity",
  "GET /api/machines/:id/use",
  "GET /api/machines/:id/collections",
  "GET /api/machines/:id/collections/:name",
  "GET /api/machines/:id/settings-history",
  "GET /api/machines/:id/settings-history/with-edits",
  "GET /api/machines/:id/paired-devices",
  "GET /api/machines/:id/tablet-versions",
  "GET /api/machines/:id/set-aside-deliveries",
  "GET /api/machines/:id/sharing-status",
  "GET /api/machines/:id/live",
  "POST /api/machines/:id/settings-edits",
  "GET /api/machines/:id/settings-edits",
  "GET /api/machines/:id/settings-edits/:editId",
  // A Machine's Tablet Software and its Software Actions are read by Staff; the install forms' sources are an Admin's, and making
  // one is too but that Staff at the Machine's Location reload the Skin or restart the Skin view, which the service judges by kind (ADR-0034, #661).
  "GET /api/machines/:id/tablet-software",
  "POST /api/machines/:id/software-actions",
  "GET /api/machines/:id/software-actions",
  "GET /api/machines/:id/software-actions/:actionId",
  "GET /api/pending-machines",
  "GET /api/pending-machines/:id",
  "GET /api/shots",
  "GET /api/shots/filters",
  "GET /api/shots/summary",
  "GET /api/shots/:id",
  "PATCH /api/shots/:id",
  "GET /api/shots/:id/measurements",
  "GET /api/steam-records",
  "GET /api/steam-records/:id",
  "GET /api/steam-records/:id/measurements",
  "GET /api/questions",
  "GET /api/questions/totals",
  "GET /api/questions/:id",
  "GET /api/oauth/requests/:id",
  "POST /api/oauth/requests/:id/approve",
  "POST /api/oauth/requests/:id/deny",
  "GET /api/connected-apps",
  "POST /api/connected-apps/:id/disconnect",
];

/** Staff's routes that read Drafts, which a Viewer, who may change nothing in the Library, never sees (ADR-0032). */
const DRAFT_READS = ["GET /api/drafts", "GET /api/drafts/:id", "GET /api/drafts/:id/simulation", "GET /api/drafts/:id/trying", "GET /api/drafts/:id/trials/:trialId"];

/**
 * Routes a Viewer may use, who sees what Staff see but Drafts and changes nothing: Staff's that read, signing out,
 * answering an app's request to connect, which acts as the Viewer, reading only, and disconnecting their own
 * Connected Apps.
 */
const VIEWER = [
  ...STAFF.filter((name) => name.startsWith("GET ") && !DRAFT_READS.includes(name)),
  "DELETE /api/session",
  "POST /api/oauth/requests/:id/approve",
  "POST /api/oauth/requests/:id/deny",
  "POST /api/connected-apps/:id/disconnect",
];

interface Route {
  method: string;
  path: string;
  name: string;
}

describe("who may use each route", () => {
  let server: TestServer;
  let staff: AdminApi;
  let viewer: AdminApi;
  let routes: Route[];

  beforeAll(async () => {
    server = await startTestServer();
    const api = await AdminApi.setUp(server.url);
    const lab = await api.createLocation("Lab", "UTC");
    const { link } = await api.invite("sam@example.com", "staff", [lab.id]);
    staff = AdminApi.signedInAs(server.url, await acceptInvite(server.url, link, { name: "Sam Staff", password: "sam's password" }));
    const { link: viewerLink } = await api.invite("val@example.com", "viewer");
    viewer = AdminApi.signedInAs(server.url, await acceptInvite(server.url, viewerLink, { name: "Val Viewer", password: "val's password" }));
    routes = [...server.output().matchAll(/Mapped \{(\/\S+), (\w+)\} route/g)].map(([, path, method]) => ({
      method: method!,
      path: path!,
      name: `${method} ${path}`,
    }));
    // Signing out last, as it ends Sam's and Val's sessions.
    routes.sort((a, b) => Number(a.name === "DELETE /api/session") - Number(b.name === "DELETE /api/session"));
  });
  afterAll(async () => {
    await server?.stop();
  });

  /** Calls the route, each parameter filled in with an id nothing has, as the account given or signed out. */
  async function refusal(route: Route, as: AdminApi | undefined): Promise<{ status: number; message: unknown }> {
    const path = route.path.replace(/^\/api/, "").replace(/:\w+/g, () => randomUUID());
    const response = as ? await as.call(route.method, path) : await staff.call(route.method, path, undefined, {});
    const body = await response.text();
    return { status: response.status, message: body.startsWith("{") ? (JSON.parse(body) as { message?: unknown }).message : body };
  }

  it("names only routes the server maps", () => {
    expect(routes.length).toBeGreaterThan(PUBLIC.length + STAFF.length);
    expect([...PUBLIC, ...BEARER, ...STAFF].filter((name) => !routes.some((route) => route.name === name))).toEqual([]);
  });

  it("refuses every route but the public ones to anyone not signed in", async () => {
    for (const route of routes.filter((route) => !BEARER.includes(route.name))) {
      const { status, message } = await refusal(route, undefined);
      if (PUBLIC.includes(route.name)) expect(status, route.name).not.toBe(401);
      else expect({ route: route.name, status, message }).toEqual({ route: route.name, status: 401, message: "Sign in to continue" });
    }
  });

  it("refuses the MCP endpoint to anyone without an access token, signed in or not", async () => {
    for (const route of routes.filter((route) => BEARER.includes(route.name))) {
      for (const as of [undefined, staff, viewer]) {
        const { status, message } = await refusal({ ...route, method: "POST" }, as);
        expect({ route: route.name, status, message }).toEqual({ route: route.name, status: 401, message: undefined });
      }
    }
  });

  it("refuses Staff every route but the public ones and those for Staff", async () => {
    for (const route of routes.filter((route) => !PUBLIC.includes(route.name) && !BEARER.includes(route.name))) {
      const { status, message } = await refusal(route, staff);
      const refused = status === 403 && message === "Only an Admin can do this";
      expect({ route: route.name, refused, status }).toEqual({ route: route.name, refused: !STAFF.includes(route.name), status: expect.any(Number) });
    }
  });

  it("refuses a Viewer every route but the public ones and those for Viewers, saying why", async () => {
    for (const route of routes.filter((route) => !PUBLIC.includes(route.name) && !BEARER.includes(route.name))) {
      const { status, message } = await refusal(route, viewer);
      const why = VIEWER.includes(route.name)
        ? undefined
        : DRAFT_READS.includes(route.name)
          ? "A Viewer sees no Drafts"
          : STAFF.includes(route.name)
            ? "A Viewer can't change anything"
            : "Only an Admin can do this";
      expect({ route: route.name, refused: status === 403 ? message : undefined }).toEqual({ route: route.name, refused: why });
    }
  });
});
