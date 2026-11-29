import { expect, type Page, test } from "@playwright/test";
import { useFreshServer } from "./support/fresh-server.js";
import { signInAsAdmin } from "./support/seed.js";
import { expectTip } from "./support/tooltips.js";

// Creating and editing Locations, as an Admin whose browser is in Chicago
// while the server runs in UTC, and a Location's settings for Questions
// (#771), as an Admin, who changes them, and as Staff, who read them. The
// server has a key for the model provider, made up, as nothing here asks a
// Question: without one the switch is disabled (locations-no-key.spec.ts).
const server = useFreshServer({ env: { ANTHROPIC_API_KEY: "a-made-up-key-no-provider-knows" } });
test.use({ timezoneId: "America/Chicago" });

test.beforeEach(({ page }) => signInAsAdmin(page));

test("creating a Location defaults its time zone to the browser's", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Locations" }).click();

  await expect(page.getByRole("heading", { name: "Locations", level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "Locations", /^The sites where your machines are used\./);
  await expectTip(page.getByRole("main"), "New Location", "The time zone starts as this browser's.");
  await expect(page.getByText("No Locations yet.")).toBeVisible();
  const form = page.getByRole("form", { name: "New Location" });
  await expect(form.getByLabel("Time zone")).toHaveValue("America/Chicago");
  await form.getByLabel("Name").fill("Uptown");
  await form.getByRole("button", { name: "Create Location" }).click();

  await expect(location(page, "Uptown")).toContainText("America/Chicago");
  // The form is ready for the next one.
  await expect(form.getByLabel("Name")).toHaveValue("");
});

test("a Location can be given any IANA time zone, and an invalid one is refused", async ({ page }) => {
  await page.goto("/locations");
  const form = page.getByRole("form", { name: "New Location" });

  await form.getByLabel("Name").fill("Belmont");
  await form.getByLabel("Time zone").fill("Chicago time");
  await form.getByRole("button", { name: "Create Location" }).click();
  await expect(form.getByRole("alert")).toHaveText("Choose a time zone from the list, such as Europe/London");
  await expect(location(page, "Belmont")).toHaveCount(0);

  await form.getByLabel("Time zone").fill("Europe/London");
  await form.getByRole("button", { name: "Create Location" }).click();
  await expect(location(page, "Belmont")).toContainText("Europe/London");
});

test("a Location can be renamed and have its time zone changed", async ({ page }) => {
  await page.goto("/locations");

  await page.getByRole("button", { name: "Edit Belmont" }).click();
  const form = page.getByRole("form", { name: "Edit Belmont" });
  await expect(form.getByLabel("Name")).toHaveValue("Belmont");
  await form.getByLabel("Name").fill("Uptown");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByRole("alert")).toHaveText("A Location named Uptown already exists");

  await form.getByLabel("Name").fill("Roastery lab");
  await form.getByLabel("Time zone").fill("America/Denver");
  await form.getByRole("button", { name: "Save" }).click();

  await expect(form).toHaveCount(0);
  await expect(location(page, "Roastery lab")).toContainText("America/Denver");
  await expect(location(page, "Belmont")).toHaveCount(0);

  // The change was saved, not just shown.
  await page.reload();
  await expect(location(page, "Roastery lab")).toContainText("America/Denver");
});

const GUIDANCE = "We serve only light-roast specialty coffee;\nadvice should favour higher extraction.";

test("an Admin switches on that Questions are answered at a Location, told what that sends the model provider, and writes its House Guidance", async ({ page }) => {
  await page.goto("/locations");
  await expect(location(page, "Roastery lab")).not.toContainText("Questions are answered here via AI");
  await expect(location(page, "Roastery lab").getByRole("group", { name: "House Guidance of Roastery lab" })).toHaveCount(0);

  await page.getByRole("button", { name: "Edit Roastery lab" }).click();
  const form = page.getByRole("form", { name: "Edit Roastery lab" });
  const questions = form.getByRole("switch", { name: "Questions are answered here via AI" });
  // Off until an Admin switches it on, with no House Guidance.
  await expect(questions).not.toBeChecked();
  await expect(form.getByLabel("House Guidance", { exact: true })).toHaveValue("");
  // What switching it on sends, behind the info icon beside the switch.
  await expect(questions).toBeEnabled();
  await expectTip(
    form,
    "answering Questions",
    /^A barista can ask the built-in assistant a Question.*each Question asked here is sent to Anthropic, the model provider, with what the built-in assistant reads to answer it.*its Shots with their notes and barista names.*no account's name or email address\.$/s,
  );
  // Nothing of it is on the form itself.
  await expect(form).not.toContainText("Anthropic");
  await expectTip(form, "House Guidance", /^This Location's own text, added to every Question asked here/);

  await questions.click();
  await form.getByLabel("House Guidance", { exact: true }).fill(GUIDANCE);
  await expect(form.getByText(`${GUIDANCE.length} of 4000 characters`)).toBeVisible();
  await form.getByRole("button", { name: "Save" }).click();

  await expect(form).toHaveCount(0);
  const row = location(page, "Roastery lab");
  await expect(row).toContainText("Questions are answered here via AI");
  await expect(row.getByRole("group", { name: "House Guidance of Roastery lab" })).toContainText("advice should favour higher extraction.");
  // Saved, not just shown, and the other Location is as it was.
  await page.reload();
  await expect(location(page, "Roastery lab")).toContainText("Questions are answered here via AI");
  await expect(location(page, "Uptown")).not.toContainText("Questions are answered here via AI");
  await page.getByRole("button", { name: "Edit Roastery lab" }).click();
  await expect(page.getByRole("form", { name: "Edit Roastery lab" }).getByRole("switch", { name: "Questions are answered here via AI" })).toBeChecked();
  await expect(page.getByRole("form", { name: "Edit Roastery lab" }).getByLabel("House Guidance", { exact: true })).toHaveValue(GUIDANCE);
});

test("Staff read whether Questions are answered at a Location and its House Guidance, and are offered no way to change either", async ({ page, browser }) => {
  const { locations } = (await (await page.request.get("/api/locations")).json()) as { locations: { id: string; name: string }[] };
  const lab = locations.find((each) => each.name === "Roastery lab")!;
  const invited = await page.request.post("/api/invites", { data: { email: "sam@example.com", role: "staff", locationIds: [lab.id] } });
  expect(invited.status()).toBe(201);
  const secret = new URL(((await invited.json()) as { link: string }).link).pathname.split("/").at(-1)!;

  const samsPage = await (await browser.newContext({ baseURL: server.url() })).newPage();
  expect((await samsPage.request.post(`/api/invite-links/${secret}/accept`, { data: { name: "Sam Staff", password: "staff password 1" } })).status()).toBe(201);
  await samsPage.goto("/locations");
  const row = location(samsPage, "Roastery lab");
  await expect(row).toContainText("You work here");
  await expect(row).toContainText("Questions are answered here via AI");
  await expect(row.getByRole("group", { name: "House Guidance of Roastery lab" })).toContainText("We serve only light-roast specialty coffee;");
  await expect(location(samsPage, "Uptown")).not.toContainText("Questions are answered here via AI");
  // No form of theirs: neither to edit a Location, nor to create one.
  await expect(samsPage.getByRole("button", { name: /^Edit / })).toHaveCount(0);
  await expect(samsPage.getByRole("switch")).toHaveCount(0);
  await expect(samsPage.getByRole("form")).toHaveCount(0);
  // And the server refuses them the change, where their Location is their own too.
  expect((await samsPage.request.patch(`/api/locations/${lab.id}`, { data: { answersQuestions: false } })).status()).toBe(403);
  expect((await samsPage.request.patch(`/api/locations/${lab.id}`, { data: { houseGuidance: "Sam's rules" } })).status()).toBe(403);
  await samsPage.context().close();
});

function location(page: Page, name: string) {
  return page.getByRole("list", { name: "Locations" }).getByRole("listitem").filter({ hasText: name });
}
