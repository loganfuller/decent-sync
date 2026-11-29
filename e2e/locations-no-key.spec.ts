import { expect, type Page, test } from "@playwright/test";
import { useFreshServer } from "./support/fresh-server.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";
import { expectTip } from "./support/tooltips.js";

// A Location's settings for Questions (#771) on a server with no key for the
// model provider, where no Question is answered whatever a Location's switch
// says: the switch is disabled, its info tip says why, and the Locations
// list shows no Location as answering Questions.
useFreshServer();

test.beforeEach(({ page }) => signInAsAdmin(page));

test("with no key for the model provider, an Admin can't switch on that Questions are answered, is told why, and still writes House Guidance", async ({ page }) => {
  await createLocation(page, "Belmont");
  await page.goto("/locations");
  await page.getByRole("button", { name: "Edit Belmont" }).click();
  const form = page.getByRole("form", { name: "Edit Belmont" });
  const questions = form.getByRole("switch", { name: "Questions are answered here via AI" });
  await expect(questions).toBeDisabled();
  await expect(questions).not.toBeChecked();
  await expectTip(form, "answering Questions", /no key for the model provider \(ANTHROPIC_API_KEY\), so this can't be changed: no Question is answered and no tablet offers Ask until whoever runs it sets one\.$/);
  // A press changes nothing.
  await questions.click({ force: true });
  await expect(questions).not.toBeChecked();

  // House Guidance is kept for when a key is set.
  await form.getByLabel("House Guidance", { exact: true }).fill("Light roasts only.");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toHaveCount(0);
  await expect(location(page, "Belmont").getByRole("group", { name: "House Guidance of Belmont" })).toContainText("Light roasts only.");
  await expect(location(page, "Belmont")).not.toContainText("Questions are answered here via AI");
});

test("a Location switched on before the key was taken away is listed as answering none, shows as on in its form, and can't be changed until there is one", async ({ page }) => {
  const { locations } = (await (await page.request.get("/api/locations")).json()) as { locations: { id: string; name: string }[] };
  const belmont = locations.find((each) => each.name === "Belmont")!;
  // As through the REST API or an assistant, which the server still takes, to no effect.
  expect((await page.request.patch(`/api/locations/${belmont.id}`, { data: { answersQuestions: true } })).status()).toBe(200);
  await page.goto("/locations");
  await expect(location(page, "Belmont")).toContainText("America/Chicago");
  await expect(location(page, "Belmont")).not.toContainText("Questions are answered here via AI");
  await page.getByRole("button", { name: "Edit Belmont" }).click();
  const form = page.getByRole("form", { name: "Edit Belmont" });
  const questions = form.getByRole("switch", { name: "Questions are answered here via AI" });
  await expect(questions).toBeChecked();
  await expect(questions).toBeDisabled();
  // Saving the rest leaves it as it was.
  await form.getByLabel("Name").fill("Belmont Avenue");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toHaveCount(0);
  const { locations: after } = (await (await page.request.get("/api/locations")).json()) as { locations: { name: string; answersQuestions: boolean }[] };
  expect(after.find((each) => each.name === "Belmont Avenue")?.answersQuestions).toBe(true);
  // The list as reloaded after the save, which draws the new name with the time zone.
  await expect(location(page, "Belmont Avenue")).toContainText("America/Chicago");
  await expect(location(page, "Belmont Avenue")).not.toContainText("Questions are answered here via AI");
});

function location(page: Page, name: string) {
  return page.getByRole("list", { name: "Locations" }).getByRole("listitem").filter({ hasText: name });
}
