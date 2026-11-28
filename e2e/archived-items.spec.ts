import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import { NO_DYE2_LISTS } from "../server/test/support/simulated-tablet.js";
import { roastDay } from "./support/days.js";
import { useFreshServer } from "./support/fresh-server.js";
import { expectFits, textContrast } from "./support/layout.js";
import { field, rows } from "./support/locators.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";
import { tabletAt } from "./support/tablets.js";

// Archived items where nobody asked for them, and where someone did (ticket
// #740): a Location's Recipes card and a Bean's Batches card keep what is
// Archived or finished behind one line; an Archived item's own page leads
// with a banner that says when it was Archived and by what, and restores
// it; and each list's Archived view says the same in a column, the latest
// first. A simulated tablet running the built plugin brings the Profile; its
// serial is made up.
const server = useFreshServer({ env: { SYNC_HEARTBEAT_SECONDS: "1" } });
const PHONE = { width: 393, height: 852 };
const WIDE = { width: 1280, height: 800 };

type Record_ = Record<string, unknown>;

async function post<T>(page: Page, path: string, data: unknown): Promise<T> {
  const response = await page.request.post(path, { data });
  expect(response.status(), `${path}: ${await response.text()}`).toBe(201);
  return (await response.json()) as T;
}

async function put(page: Page, path: string, data: unknown): Promise<void> {
  const response = await page.request.put(path, { data });
  expect(response.status(), `${path}: ${await response.text()}`).toBe(200);
}

const archive = (page: Page, path: string, archived = true) => put(page, `/api/${path}/archived`, { archived });
const bean = async (page: Page, name: string) => (await post<{ bean: { id: string } }>(page, "/api/beans", { content: { roaster: "Lantern Coffee Roasters", name } })).bean.id;
const batch = async (page: Page, beanId: string, at: { id: string }, content: Record_) =>
  (await post<{ batch: { id: string } }>(page, "/api/bean-batches", { beanId, content, locations: [{ locationId: at.id }] })).batch.id;
const recipe = async (page: Page, at: { id: string }, slot: number | null, name: string) =>
  (await post<{ recipe: { id: string } }>(page, "/api/recipes", { locationId: at.id, slot, content: { name, dose: 18 } })).recipe.id;

/** Today, as the management interface writes a day in these specs' browser: "Nov 28". */
const today = () => roastDay(new Date().toISOString());

/** Runs `work` with a page signed in as a new account: Staff working at the Locations given, or a Viewer. */
async function asNew(page: Page, browser: Browser, role: "staff" | "viewer", locationIds: string[], work: (page: Page) => Promise<void>) {
  const { link } = await post<{ link: string }>(page, "/api/invites", { email: `${role}-${Date.now()}@example.com`, role, locationIds });
  const context = await browser.newContext({ baseURL: server.url() });
  try {
    const accepted = await context.request.post(`/api/invite-links/${new URL(link).pathname.split("/").at(-1)}/accept`, { data: { name: role === "staff" ? "Sam Staff" : "Val Viewer", password: "account password 1" } });
    expect(accepted.status()).toBe(201);
    await work(await context.newPage());
  } finally {
    await context.close();
  }
}

/**
 * Answers the routes matching `url` as the previous release's server does
 * (ADR-0025): without when an item was Archived, what Archived it, or where
 * a listed batch was finished, at any depth of the answer.
 */
async function asPreviousRelease(page: Page, url: string | RegExp) {
  const older = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(older);
    if (typeof value !== "object" || value === null) return value;
    const { archivedAt: _at, archivedBy: _by, ...rest } = value as Record_;
    return Object.fromEntries(Object.entries(rest).map(([key, held]) => [key, older(held)]));
  };
  await page.route(url, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const answer = await route.fetch();
    const body = older(await answer.json()) as Record_;
    // A Bean's batches came without where each was finished, which only the read of one batch gave.
    if (Array.isArray((body.bean as Record_ | undefined)?.batches)) for (const each of (body.bean as { batches: Record_[] }).batches) delete each.finished;
    await route.fulfill({ response: answer, json: body });
  });
}

const banner = (page: Page) => page.getByRole("region", { name: "Archived", exact: true });

test.beforeEach(({ page }) => signInAsAdmin(page));

test("a Location's Recipes card lists no Archived Recipe, keeps them behind a line that shows and hides them, closed whenever the page is opened, and restores one from its row", async ({ page, browser }) => {
  const lab = await createLocation(page, "Card lab");
  const other = await createLocation(page, "Card cafe");
  await recipe(page, lab, 1, "Card House");
  await recipe(page, lab, null, "Card Guest");
  const first = await recipe(page, lab, null, "Card Retired");
  // In a slot until Archived, which takes it out.
  const second = await recipe(page, lab, 2, "Card Seasonal");
  await archive(page, `recipes/${first}`);
  await archive(page, `recipes/${second}`);

  await page.goto(`/locations/${lab.id}`);
  const card = page.getByRole("region", { name: "Recipes", exact: true });
  // Every Recipe under the line about tablets is on each tablet there: none is Archived.
  await expect(card.getByText("Found on each tablet here in DYE2's Select Recipe page.")).toBeVisible();
  await expect(rows(card.getByRole("table", { name: "Recipes in no slot" }))).toHaveText([/^Card Guest/]);
  await expect(rows(card.getByRole("table", { name: "Recipe Slots" }))).toHaveText([/^1Card House/]);
  await expect(card.getByRole("table", { name: "Archived Recipes" })).toHaveCount(0);
  await expect(card.getByRole("link", { name: "Card Retired" })).toHaveCount(0);

  // One line says how many, with a real button that shows them, in a table of their own, the latest Archived first.
  await expect(card.getByText("2 Archived Recipes are kept here.")).toBeVisible();
  const show = card.getByRole("button", { name: "Show them" });
  await expect(show).toHaveAttribute("aria-expanded", "false");
  await show.click();
  const archived = card.getByRole("table", { name: "Archived Recipes" });
  await expect(rows(archived)).toHaveText([/^Card Seasonal/, /^Card Retired/]);
  await expect(rows(archived).first()).toContainText(`${today()} by you`);
  await expect(rows(card.getByRole("table", { name: "Recipes in no slot" }))).toHaveText([/^Card Guest/]);
  const hide = card.getByRole("button", { name: "Hide them" });
  await expect(hide).toHaveAttribute("aria-expanded", "true");
  await expect(card.getByRole("button", { name: "Show them" })).toHaveCount(0);

  // It reads in the dark theme and fits a phone's width, opened.
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  expect(await textContrast(hide), "dark: Hide them").toBeGreaterThanOrEqual(4.5);
  expect(await textContrast(card.getByText("2 Archived Recipes are kept here.")), "dark: the line").toBeGreaterThanOrEqual(4.5);
  await page.setViewportSize(PHONE);
  await expectFits(page, PHONE.width);
  await page.setViewportSize(WIDE);
  await page.emulateMedia({ colorScheme: "light" });

  // Hidden again, and closed whenever the page is opened.
  await hide.click();
  await expect(archived).toHaveCount(0);
  await show.click();
  await expect(archived).toBeVisible();
  await page.reload();
  await expect(card.getByText("2 Archived Recipes are kept here.")).toBeVisible();
  await expect(card.getByRole("table", { name: "Archived Recipes" })).toHaveCount(0);

  // Restored from its row, it leaves the Archived table for the Recipes in no slot, and the line counts one fewer.
  await card.getByRole("button", { name: "Show them" }).click();
  await archived.getByRole("button", { name: "Restore Card Retired" }).click();
  await expect(card.getByRole("status").filter({ hasText: "Card Retired restored." })).toBeVisible();
  await expect(rows(archived)).toHaveText([/^Card Seasonal/]);
  await expect(rows(card.getByRole("table", { name: "Recipes in no slot" }))).toHaveText([/^Card Guest/, /^Card Retired/]);
  await expect(card.getByText("1 Archived Recipe is kept here.")).toBeVisible();

  // Restore is for those who restore it on its page: Staff working there, not Staff elsewhere, nor a Viewer.
  await asNew(page, browser, "staff", [lab.id], async (sams) => {
    await sams.goto(`/locations/${lab.id}`);
    const samsCard = sams.getByRole("region", { name: "Recipes", exact: true });
    await samsCard.getByRole("button", { name: "Show them" }).click();
    await expect(samsCard.getByRole("table", { name: "Archived Recipes" }).getByRole("button", { name: "Restore Card Seasonal" })).toBeVisible();
  });
  for (const [role, at] of [["staff", [other.id]], ["viewer", []]] as const) {
    await asNew(page, browser, role, [...at], async (theirs) => {
      await theirs.goto(`/locations/${lab.id}`);
      const theirCard = theirs.getByRole("region", { name: "Recipes", exact: true });
      await theirCard.getByRole("button", { name: "Show them" }).click();
      await expect(rows(theirCard.getByRole("table", { name: "Archived Recipes" }))).toHaveText([/^Card Seasonal/]);
      await expect(theirCard.getByRole("button", { name: /^Restore/ })).toHaveCount(0);
    });
  }

  // With none Archived, the card has no such line.
  await archived.getByRole("button", { name: "Restore Card Seasonal" }).click();
  await expect(card.getByText(/Archived Recipes? (is|are) kept here/)).toHaveCount(0);
  await expect(card.getByRole("button", { name: /them$/ })).toHaveCount(0);
});

test("a Bean's Batches card lists its batches at a Location now, keeps the finished and Archived behind a line with each one's Status, and lists them all on an Archived Bean's page", async ({ page }) => {
  const downtown = await createLocation(page, "Batch Downtown");
  const house = await bean(page, "Card Espresso");
  await batch(page, house, downtown, { roastDate: "2026-11-17", batchCode: "CE-0411" });
  const finished = await batch(page, house, downtown, { roastDate: "2026-11-03", batchCode: "CE-0398" });
  const gone = await batch(page, house, downtown, { roastDate: "2026-10-20", batchCode: "CE-0380" });
  await put(page, `/api/bean-batches/${finished}/locations/${downtown.id}`, { atLocation: false });
  await archive(page, `bean-batches/${gone}`);

  await page.goto(`/library/beans/${house}`);
  const card = page.getByRole("region", { name: "Batches", exact: true });
  await expect(rows(card.getByRole("table", { name: "Batches", exact: true }))).toHaveText([new RegExp(`^${roastDay("2026-11-17")}CE-0411Batch Downtown`)]);
  await expect(card).toContainText("1 at a Location");
  await expect(card.getByText("CE-0398")).toHaveCount(0);
  await expect(card.getByText("CE-0380")).toHaveCount(0);

  // The line, in the same form as a Location's, and the rest under it, each with its Batch Code and Status.
  await expect(card.getByText("2 finished or Archived batches.")).toBeVisible();
  await card.getByRole("button", { name: "Show them" }).click();
  const rest = card.getByRole("table", { name: "Finished and Archived batches" });
  await expect(rest.getByRole("columnheader")).toHaveText(["Roasted", "Batch Code", "Status"]);
  await expect(rows(rest)).toHaveText([
    `${roastDay("2026-11-03")}CE-0398Finishedat Batch Downtown on ${today()}`,
    `${roastDay("2026-10-20")}CE-0380Archivedon ${today()}`,
  ]);
  await expect(rest.getByRole("link", { name: /CE-0380/ })).toHaveAttribute("href", `/library/bean-batches/${gone}`);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  expect(await textContrast(rest.getByText(`on ${today()}`, { exact: true })), "dark: the day").toBeGreaterThanOrEqual(4.5);
  await page.setViewportSize(PHONE);
  await expectFits(page, PHONE.width);
  await page.setViewportSize(WIDE);
  await page.emulateMedia({ colorScheme: "light" });
  await card.getByRole("button", { name: "Hide them" }).click();
  await expect(rest).toHaveCount(0);
  // Closed whenever the page is opened.
  await card.getByRole("button", { name: "Show them" }).click();
  await page.reload();
  await expect(card.getByRole("button", { name: "Show them" })).toBeVisible();
  await expect(rest).toHaveCount(0);

  // The Bean Batches list's Finished and Archived view says the day beside an Archived batch's Status.
  await page.goto("/library/bean-batches?view=archived");
  const done = page.getByRole("table", { name: "Finished and Archived Bean Batches" });
  await expect(rows(done).filter({ hasText: "CE-0380" })).toContainText(`Archivedon ${today()}`);
  await expect(rows(done).filter({ hasText: "CE-0398" })).toContainText(/Finished$|FinishedRestore|Finished/);
  await expect(rows(done).filter({ hasText: "CE-0398" })).not.toContainText(`on ${today()}`);

  // Against the previous release's server, each Status is said alone, and nothing fails.
  await asPreviousRelease(page, /\/api\/(beans|bean-batches)(\/[^/]+)?$/);
  await page.goto(`/library/beans/${house}`);
  await card.getByRole("button", { name: "Show them" }).click();
  await expect(rows(rest)).toHaveText([`${roastDay("2026-11-03")}CE-0398Finished`, `${roastDay("2026-10-20")}CE-0380Archived`]);
  await page.goto("/library/bean-batches?view=archived");
  await expect(rows(done).filter({ hasText: "CE-0380" })).toContainText("Archived");
  await expect(done).not.toContainText(`on ${today()}`);
  await page.unrouteAll({ behavior: "wait" });

  // An Archived Bean's page is where someone asked for it: every batch, each with its Status, and no line.
  await archive(page, `beans/${house}`);
  await page.goto(`/library/beans/${house}`);
  await expect(banner(page)).toBeVisible();
  const all = card.getByRole("table", { name: "Batches", exact: true });
  await expect(all.getByRole("columnheader")).toHaveText(["Roasted", "Batch Code", "Status"]);
  await expect(rows(all)).toHaveText([
    `${roastDay("2026-11-17")}CE-0411Not Archivedkept at Batch Downtown`,
    `${roastDay("2026-11-03")}CE-0398Finishedat Batch Downtown on ${today()}`,
    `${roastDay("2026-10-20")}CE-0380Archivedon ${today()}`,
  ]);
  await expect(card.getByRole("button", { name: /them$/ })).toHaveCount(0);
  await expect(card.getByText(/finished or Archived batch/)).toHaveCount(0);
  // New Batch stays hidden while the Bean is Archived.
  await expect(card.getByRole("button", { name: "New Batch" })).toHaveCount(0);
  await page.setViewportSize(PHONE);
  await expectFits(page, PHONE.width);
  await page.setViewportSize(WIDE);
});

/** An Archived item of one kind, as its page shows it. */
interface Kind {
  name: string;
  /** Its page, and its route in the REST API. */
  page: string;
  api: string;
  /** What its heading reads. */
  title: string | RegExp;
  /** The link back from its page, Archived and not. */
  back: [archived: string, current: string | RegExp];
  backTo: string;
  /** What the banner's second line says Archived means for the kind. */
  means: RegExp;
}

test("an Archived item's page, for each of the seven kinds, leads with a banner that says when and by what, what it means and Restore; restores from it; and has no badge, no other Restore and no note", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const downtown = await createLocation(page, "Banner Downtown");
  await tabletAt(page, server, "Banner 1", downtown, "74001", { "/beans": [], "/bean-batches": [], "/grinders": [], ...NO_DYE2_LISTS });
  const beanId = await bean(page, "Banner Guji");
  const ofBean = await bean(page, "Banner House");
  const batchId = await batch(page, ofBean, downtown, { roastDate: "2026-11-10", batchCode: "BG-0405" });
  const grinder = (await post<{ grinder: { id: string } }>(page, "/api/grinders", { locationId: downtown.id, content: { model: "Banner Mythos" } })).grinder.id;
  const basket = (await post<{ basket: { id: string } }>(page, "/api/baskets", { locationId: downtown.id, content: { name: "Banner 18g", size: "double" } })).basket.id;
  const tool = (await post<{ tool: { id: string } }>(page, "/api/tools", { locationId: downtown.id, content: { name: "Banner Tamper" } })).tool.id;
  const recipeId = await recipe(page, downtown, 3, "Banner Guest");
  let profiles: { id: string; profileId?: string | null; title: string | null }[] = [];
  await expect
    .poll(async () => {
      profiles = ((await (await page.request.get("/api/profiles")).json()) as { profiles: typeof profiles }).profiles.filter((profile) => profile.title);
      return profiles.length;
    })
    .toBeGreaterThan(0);
  const profile = profiles[0]!;
  const profileAddress = encodeURIComponent(profile.profileId ?? profile.id);

  const kept = /kept, so past Shots still name it\./;
  const kinds: Kind[] = [
    { name: "Bean", page: `/library/beans/${beanId}`, api: `beans/${beanId}`, title: "Banner Guji", back: ["← Beans, Archived", "← Beans"], backTo: "/library/beans?view=archived", means: /^It is offered nowhere and is on no tablet's list, but kept/ },
    { name: "Bean Batch", page: `/library/bean-batches/${batchId}`, api: `bean-batches/${batchId}`, title: /Banner House/, back: ["← Bean Batches, Finished and Archived", "← Bean Batches"], backTo: "/library/bean-batches?view=archived", means: /^It is offered nowhere and is on no tablet's list, but kept/ },
    { name: "Grinder", page: `/library/grinders/${grinder}`, api: `grinders/${grinder}`, title: "Banner Mythos", back: ["← Grinders, Archived", "← Grinders"], backTo: "/library/grinders?view=archived", means: /^It is offered nowhere and archived on every tablet that holds it, but kept/ },
    { name: "Profile", page: `/library/profiles/${profileAddress}`, api: `profiles/${profileAddress}`, title: profile.title!, back: ["← Profiles, Archived", "← Profiles"], backTo: "/library/profiles?view=archived", means: /^It is shown nowhere and hidden on every tablet, but kept/ },
    { name: "Basket", page: `/library/baskets/${basket}`, api: `baskets/${basket}`, title: "Banner 18g", back: ["← Baskets, Archived", "← Baskets"], backTo: "/library/baskets?view=archived", means: /^It is shown nowhere and removed from every tablet's DYE2 list, but kept/ },
    { name: "Tool", page: `/library/tools/${tool}`, api: `tools/${tool}`, title: "Banner Tamper", back: ["← Tools, Archived", "← Tools"], backTo: "/library/tools?view=archived", means: /^It is shown nowhere and removed from every tablet's DYE2 list, but kept/ },
    { name: "Recipe", page: `/library/recipes/${recipeId}`, api: `recipes/${recipeId}`, title: "Banner Guest", back: ["← Recipes, Archived", "← Banner Downtown"], backTo: "/library/recipes?view=archived", means: /^It is in no slot and on no tablet, but kept/ },
  ];
  for (const kind of kinds) await archive(page, kind.api);

  for (const kind of kinds) {
    await test.step(`${kind.name}, for the Admin who Archived it`, async () => {
      await page.goto(kind.page);
      const heading = page.getByRole("heading", { level: 1 });
      await expect(heading).toContainText(kind.title);
      // When and by what, what it means for the kind and what restoring does, and Restore.
      await expect(banner(page).getByText(`Archived on ${today()} by you`, { exact: true })).toBeVisible();
      await expect(banner(page).getByText(kind.means)).toBeVisible();
      await expect(banner(page)).toContainText(kept);
      await expect(banner(page)).toContainText("Restoring it ");
      await expect(banner(page).getByRole("button", { name: "Restore", exact: true })).toBeVisible();
      // Under the name and above the cards.
      const [named, said, firstCard] = await Promise.all([heading.boundingBox(), banner(page).boundingBox(), page.locator("[data-slot=card]").first().boundingBox()]);
      expect(said!.y).toBeGreaterThan(named!.y);
      expect(said!.y + said!.height).toBeLessThanOrEqual(firstCard!.y);

      // No badge beside the name, no other Restore among the page's buttons or in its menu, no "Nowhere: Archived" and no note in its card.
      await expect(heading).not.toContainText("Archived");
      await expect(page.getByRole("button", { name: "Restore", exact: true })).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Archive", exact: true })).toHaveCount(0);
      const more = page.getByRole("button", { name: "More", exact: true });
      if ((await more.count()) > 0) {
        await more.click();
        await expect(page.getByRole("menuitem", { name: "Restore" })).toHaveCount(0);
        await expect(page.getByRole("menuitem", { name: "Delete" })).toBeVisible();
        await page.keyboard.press("Escape");
      } else if (kind.name !== "Profile") {
        await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
      }
      await expect(page.getByRole("main")).not.toContainText("Nowhere: Archived");
      await expect(page.getByRole("main")).not.toContainText("It is Archived, so");
      await expect(page.getByRole("main")).not.toContainText("while Archived");

      // The link back leads to the Archived view of its list, and reads as that.
      const back = page.getByRole("link", { name: kind.back[0], exact: true });
      await expect(back).toHaveAttribute("href", kind.backTo);

      // It reads in the dark theme and fits a phone's width.
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      expect(await textContrast(banner(page).getByText(kind.means)), `dark: ${kind.name}'s banner`).toBeGreaterThanOrEqual(4.5);
      expect(await textContrast(banner(page).getByRole("button", { name: "Restore" })), `dark: ${kind.name}'s Restore`).toBeGreaterThanOrEqual(4.5);
      await page.setViewportSize(PHONE);
      await expectFits(page, PHONE.width);
      await expect(banner(page).getByRole("button", { name: "Restore" })).toBeInViewport();
      await page.setViewportSize(WIDE);
      await page.emulateMedia({ colorScheme: "light" });

      await back.click();
      await expect(page).toHaveURL(new RegExp(`${kind.backTo.replace("?", "\\?")}$`));
    });
  }

  // What its cards said of being Archived reads without it.
  await page.goto(kinds[0]!.page);
  await expect(field(page.getByLabel("In the Library", { exact: true }), "Offered at")).toHaveText("Nowhere");
  await page.goto(kinds[2]!.page);
  await expect(field(page.getByLabel("In the Library", { exact: true }), "Offered")).toHaveText("Nowhere");
  await page.goto(kinds[6]!.page);
  await expect(page.getByText("Kept at Banner Downtown in no slot")).toBeVisible();

  // Against the previous release's server the banner says "Archived" with no day and no name, and still restores.
  await asPreviousRelease(page, /\/api\/(beans|bean-batches|grinders|profiles|baskets|tools|recipes)\/[^/]+$/);
  for (const kind of kinds) {
    await page.goto(kind.page);
    await expect(banner(page).getByText("Archived", { exact: true }), kind.name).toBeVisible();
    await expect(banner(page), kind.name).not.toContainText(today());
    await expect(banner(page), kind.name).not.toContainText("by you");
    await expect(banner(page).getByText(kind.means), kind.name).toBeVisible();
    await expect(banner(page).getByRole("button", { name: "Restore" }), kind.name).toBeVisible();
  }
  await page.unrouteAll({ behavior: "wait" });

  // Staff, who read no other account's name, and may restore: every kind but a Recipe at a Location they do not work at.
  const elsewhere = await createLocation(page, "Banner Riverside");
  await asNew(page, browser, "staff", [elsewhere.id], async (sams) => {
    for (const kind of kinds) {
      await sams.goto(kind.page);
      await expect(banner(sams).getByText(`Archived on ${today()} by an account`, { exact: true }), kind.name).toBeVisible();
      await expect(banner(sams).getByRole("button", { name: "Restore" }), kind.name).toHaveCount(kind.name === "Recipe" ? 0 : 1);
      // Delete is an Admin's, so Staff have no menu left on an Archived batch.
      await expect(sams.getByRole("button", { name: "Delete", exact: true }), kind.name).toHaveCount(0);
    }
    // A batch's page has no More menu with nothing in it, and a Recipe's keeps its copy.
    await sams.goto(kinds[1]!.page);
    await expect(banner(sams)).toBeVisible();
    await expect(sams.getByRole("button", { name: "More", exact: true })).toHaveCount(0);
  });
  // A Viewer sees the banner without Restore.
  await asNew(page, browser, "viewer", [], async (vals) => {
    for (const kind of kinds) {
      await vals.goto(kind.page);
      await expect(banner(vals).getByText(`Archived on ${today()} by an account`, { exact: true }), kind.name).toBeVisible();
      await expect(banner(vals).getByText(kind.means), kind.name).toBeVisible();
      await expect(vals.getByRole("button", { name: "Restore" }), kind.name).toHaveCount(0);
      await expect(vals.getByRole("link", { name: kind.back[0], exact: true }), kind.name).toBeVisible();
    }
  });

  // Restoring from the banner works as the page's Restore did: the banner goes, Archive is back, and the link back is the list's.
  for (const kind of kinds) {
    await test.step(`${kind.name}, restored from its banner`, async () => {
      await page.goto(kind.page);
      await banner(page).getByRole("button", { name: "Restore" }).click();
      await expect(banner(page)).toHaveCount(0);
      await expect(page.getByRole("link", { name: kind.back[1], exact: true })).toBeVisible();
      const item = Object.values((await (await page.request.get(`/api/${kind.api}`)).json()) as Record<string, { archived: boolean; archivedAt: unknown }>)[0]!;
      expect(item).toMatchObject({ archived: false, archivedAt: null });
      const more = page.getByRole("button", { name: "More", exact: true });
      if ((await more.count()) > 0) {
        await more.click();
        await expect(page.getByRole("menuitem", { name: "Archive", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
      } else {
        await expect(page.getByRole("button", { name: "Archive", exact: true })).toBeVisible();
      }
    });
  }
});

test("a refused restore says why in the banner, with a link to the batch that took the Batch Code", async ({ page }) => {
  const downtown = await createLocation(page, "Refused Downtown");
  const house = await bean(page, "Refused House");
  const taken = await batch(page, house, downtown, { roastDate: "2026-11-10", batchCode: "RF-0405" });
  await archive(page, `bean-batches/${taken}`);
  // Archived, its code is free, and the next roast takes it.
  const holder = await batch(page, house, downtown, { roastDate: "2026-11-24", batchCode: "RF-0405" });

  await page.goto(`/library/bean-batches/${taken}`);
  await banner(page).getByRole("button", { name: "Restore" }).click();
  const refusal = banner(page).getByRole("alert");
  await expect(refusal).toContainText("Another batch holds the Batch Code RF-0405");
  await expect(refusal.getByRole("link")).toHaveAttribute("href", `/library/bean-batches/${holder}`);
  // Still Archived, with its banner and Restore.
  await expect(banner(page).getByText(`Archived on ${today()} by you`, { exact: true })).toBeVisible();
  await expect(banner(page).getByRole("button", { name: "Restore" })).toBeEnabled();
  await page.setViewportSize(PHONE);
  await expectFits(page, PHONE.width);
  await page.setViewportSize(WIDE);
});

test("each list's Archived view has an Archived column with the day and what Archived it, the latest Archived first, written under the name at a phone's width", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const downtown = await createLocation(page, "Column Downtown");
  // Of each kind, two Archived one after the other: the second is the latest.
  const make: Record<string, (name: string) => Promise<string>> = {
    beans: async (name) => bean(page, name),
    grinders: async (name) => (await post<{ grinder: { id: string } }>(page, "/api/grinders", { locationId: downtown.id, content: { model: name } })).grinder.id,
    baskets: async (name) => (await post<{ basket: { id: string } }>(page, "/api/baskets", { locationId: downtown.id, content: { name, size: "double" } })).basket.id,
    tools: async (name) => (await post<{ tool: { id: string } }>(page, "/api/tools", { locationId: downtown.id, content: { name } })).tool.id,
    recipes: async (name) => recipe(page, downtown, null, name),
  };
  // Named so the list's own order, by name, is the other way round.
  for (const [path, create] of Object.entries(make)) {
    const earlier = await create("Column Zeta");
    const latest = await create("Column Alpha");
    const last = await create("Column Mid");
    await archive(page, `${path}/${latest}`);
    await archive(page, `${path}/${last}`);
    await archive(page, `${path}/${earlier}`);
    // Restored and Archived again, the latest change is what counts.
    await archive(page, `${path}/${latest}`, false);
    await archive(page, `${path}/${latest}`);
  }

  // The rows this test made: the tests before it left Archived items of their own on the server they share.
  const mine = (table: Locator) => rows(table).filter({ hasText: "Column " });
  const lists: [path: string, table: string][] = [
    ["beans", "Archived Beans"],
    ["grinders", "Archived Grinders"],
    ["baskets", "Archived Baskets"],
    ["tools", "Archived Tools"],
    ["recipes", "Archived Recipes at Column Downtown"],
  ];
  for (const [path, name] of lists) {
    await test.step(name, async () => {
      await page.goto(`/library/${path}?view=archived`);
      const table = page.getByRole("table", { name, exact: true });
      await expect(table.getByRole("columnheader", { name: "Archived", exact: true })).toBeVisible();
      await expect(mine(table)).toHaveText([/^Column Alpha/, /^Column Zeta/, /^Column Mid/]);
      // The day, with what Archived it in muted text beside it.
      const cell = mine(table).first().getByRole("cell").filter({ hasText: `${today()} by you` });
      await expect(cell).toBeVisible();
      await expect(cell.getByText("by you")).toHaveClass(/text-muted-foreground/);
      await expect(mine(table).first().getByRole("button", { name: "Restore Column Alpha" })).toBeVisible();

      // In the dark theme, and at a phone's width, where the column gives way to a line under the name and Restore stays in view.
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      expect(await textContrast(cell.getByText("by you")), `dark: ${name}`).toBeGreaterThanOrEqual(4.5);
      await page.setViewportSize(PHONE);
      await expectFits(page, PHONE.width);
      await expect(table.getByRole("columnheader", { name: "Archived", exact: true })).toBeHidden();
      await expect(mine(table).first().getByText(`Archived ${today()} by you`, { exact: true })).toBeVisible();
      await expect
        .poll(() => table.evaluate((element) => Math.max(...[...element.querySelectorAll("button")].map((button) => button.getBoundingClientRect().right)) <= window.innerWidth), { message: `${name}: every Restore is in view with no scrolling sideways` })
        .toBe(true);
      await page.setViewportSize(WIDE);
      await page.emulateMedia({ colorScheme: "light" });
    });
  }

  // A Staff member reads the day, and no other account's name.
  await asNew(page, browser, "staff", [downtown.id], async (sams) => {
    await sams.goto("/library/beans?view=archived");
    await expect(rows(sams.getByRole("table", { name: "Archived Beans" })).first()).toContainText(`${today()} by an account`);
  });

  // Against the previous release's server each view has a dash for the column, in the list's own order, and nothing fails.
  await asPreviousRelease(page, /\/api\/(beans|grinders|baskets|tools|locations\/[^/]+\/recipes)$/);
  for (const [path, name] of lists) {
    await page.goto(`/library/${path}?view=archived`);
    const table = page.getByRole("table", { name, exact: true });
    await expect(mine(table), name).toHaveText([/^Column Alpha/, /^Column Mid/, /^Column Zeta/]);
    await expect(table, name).not.toContainText(today());
    await expect(mine(table).first().getByRole("button", { name: "Restore Column Alpha" }), name).toBeVisible();
  }
});

test("the Profiles list's Archived view says when a Profile was Archived, and its History names the change as before", async ({ page }) => {
  const downtown = await createLocation(page, "Whole Downtown");
  await tabletAt(page, server, "Whole 1", downtown, "74101", { "/beans": [], "/bean-batches": [], "/grinders": [], ...NO_DYE2_LISTS });
  let profiles: { id: string; profileId?: string | null; title: string | null }[] = [];
  await expect
    .poll(async () => {
      profiles = ((await (await page.request.get("/api/profiles")).json()) as { profiles: typeof profiles }).profiles.filter((profile) => profile.title);
      return profiles.length;
    })
    .toBeGreaterThan(0);
  const profile = profiles[0]!;
  const address = encodeURIComponent(profile.profileId ?? profile.id);
  await archive(page, `profiles/${address}`);

  await page.goto("/library/profiles?view=archived");
  const table = page.getByRole("table", { name: "Archived Profiles" });
  await expect(table.getByRole("columnheader", { name: "Archived", exact: true })).toBeVisible();
  await expect(rows(table).filter({ hasText: profile.title! })).toContainText(`${today()} by you`);

  // Its History names the change as before. A Profile's Versions, which mark an Archived version, are profile-page.spec.ts's.
  await page.goto(`/library/profiles/${address}`);
  await expect(banner(page)).toBeVisible();
  const history = page.getByRole("table", { name: "History" });
  await expect(history).toContainText("Archived");
  await expect(history).toContainText("Yes");
});
