import { describe, expect, it } from "vitest";
import type { EditSource } from "../src/lib/api";
import { ARCHIVED_MEANS, archivedByText, archivedLine, batchIsCurrent, batchStatus, hiddenLine, latestArchivedFirst, listBack } from "../src/lib/archived";

const NOW = new Date("2026-11-28T12:00:00Z");
const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const account = (id: string, name: string | null, app?: string): EditSource => ({
  machine: null,
  tabletId: null,
  barista: null,
  account: { id, name },
  connectedApp: app === undefined ? null : { id: "app", name: app, host: "assistant.example" },
});
const tablet = (name: string | null): EditSource => ({ machine: name === null ? null : { id: "m", name }, tabletId: "t", barista: null, account: null, connectedApp: null });
const oct30 = "2026-10-30T15:00:00.000Z";

describe("what Archived an item, in words", () => {
  it("names an account, the one reading as you, one a Staff member reads by no name, and the Connected App it came through", () => {
    expect(archivedByText(account("a", "Sam Staff"), "b")).toBe("by Sam Staff");
    expect(archivedByText(account("a", "Sam Staff"), "a")).toBe("by you");
    expect(archivedByText(account("a", null), "b")).toBe("by an account");
    expect(archivedByText(account("a", "Sam Staff", "Claude"), "b")).toBe("by Sam Staff, through Claude");
  });

  it("names the Machine whose tablet did, or says it is since removed, and says nothing where the server said none", () => {
    expect(archivedByText(tablet("Lab 1"), "a")).toBe("on Lab 1's tablet");
    expect(archivedByText(tablet(null), "a")).toBe("on the tablet of a Machine since removed");
    expect(archivedByText(null, "a")).toBeUndefined();
    expect(archivedByText(undefined, "a")).toBeUndefined();
  });
});

describe("the first line of an Archived item's banner", () => {
  it("says the day and what Archived it", () => {
    expect(archivedLine({ archivedAt: oct30, archivedBy: account("a", "Sam Staff") }, "b", NOW)).toBe(`Archived on ${DAY.format(new Date(oct30))} by Sam Staff`);
    expect(archivedLine({ archivedAt: oct30, archivedBy: tablet("Lab 1") }, "b", NOW)).toBe(`Archived on ${DAY.format(new Date(oct30))} on Lab 1's tablet`);
  });

  it("writes the year of a day that is not this year's", () => {
    expect(archivedLine({ archivedAt: "2025-03-02T12:00:00.000Z", archivedBy: null }, "b", NOW)).toMatch(/^Archived on .*2025/);
  });

  it("says Archived alone against the release before, which sends neither, and where the server knows neither", () => {
    expect(archivedLine({}, "b", NOW)).toBe("Archived");
    expect(archivedLine({ archivedAt: null, archivedBy: null }, "b", NOW)).toBe("Archived");
  });
});

describe("the order of a list's Archived view", () => {
  it("lists the latest Archived first, and those with no day last, as the list had them", () => {
    const items = [
      { name: "unknown b", archivedAt: null },
      { name: "older", archivedAt: "2026-10-01T00:00:00.000Z" },
      { name: "unsent" },
      { name: "newest", archivedAt: "2026-11-20T00:00:00.000Z" },
      { name: "newer", archivedAt: "2026-11-01T00:00:00.000Z" },
    ];
    expect(latestArchivedFirst(items).map((item) => item.name)).toEqual(["newest", "newer", "older", "unknown b", "unsent"]);
    // The list given is left as it was.
    expect(items[0]!.name).toBe("unknown b");
  });
});

describe("the link back from an item's page", () => {
  it("leads to its list, and from an Archived item to the view that holds it, read as that", () => {
    expect(listBack("bean", false)).toEqual({ to: "/library/beans", text: "Beans" });
    expect(listBack("bean", true)).toEqual({ to: "/library/beans?view=archived", text: "Beans, Archived" });
    expect(listBack("beanBatch", true)).toEqual({ to: "/library/bean-batches?view=archived", text: "Bean Batches, Finished and Archived" });
    expect(listBack("recipe", true)).toEqual({ to: "/library/recipes?view=archived", text: "Recipes, Archived" });
  });

  it("has what Archived means for every kind, each kept so past Shots still name it", () => {
    for (const text of Object.values(ARCHIVED_MEANS)) expect(text).toMatch(/kept, so past Shots still name it\. Restoring it /);
  });
});

describe("a batch's Status on its Bean's page", () => {
  const here = [{ location: { name: "Downtown" } }];
  const finished = [
    { location: { name: "Downtown" }, finishedAt: "2026-11-02T10:00:00.000Z" },
    { location: { name: "Riverside" }, finishedAt: "2026-11-12T10:00:00.000Z" },
  ];

  it("lists at once only a batch at a Location now that is not Archived", () => {
    expect(batchIsCurrent({ archived: false, locations: here })).toBe(true);
    expect(batchIsCurrent({ archived: true, locations: here })).toBe(false);
    expect(batchIsCurrent({ archived: false, locations: [] })).toBe(false);
  });

  it("says Archived with the day, its own Archiving before where it is or was", () => {
    expect(batchStatus({ archived: true, locations: here, archivedAt: oct30, finished }, NOW)).toEqual({ status: "Archived", detail: `on ${DAY.format(new Date(oct30))}` });
    expect(batchStatus({ archived: true, locations: [] }, NOW)).toEqual({ status: "Archived" });
  });

  it("says Finished with the Location it was last finished at and the day, or alone where the server gives none", () => {
    expect(batchStatus({ archived: false, locations: [], finished }, NOW)).toEqual({ status: "Finished", detail: `at Riverside on ${DAY.format(new Date("2026-11-12T10:00:00.000Z"))}` });
    expect(batchStatus({ archived: false, locations: [] }, NOW)).toEqual({ status: "Finished" });
    expect(batchStatus({ archived: false, locations: [], finished: [] }, NOW)).toEqual({ status: "Finished" });
  });

  it("says a batch that is neither is not Archived, with the Locations that keep it, as an Archived Bean's page lists it", () => {
    expect(batchStatus({ archived: false, locations: [...here, { location: { name: "Riverside" } }], finished }, NOW)).toEqual({ status: "Not Archived", detail: "kept at Downtown, Riverside" });
  });
});

describe("the line at the foot of a card that hides rows", () => {
  it("counts one or many", () => {
    expect(hiddenLine(1, "Archived Recipe is kept here.", "Archived Recipes are kept here.")).toBe("1 Archived Recipe is kept here.");
    expect(hiddenLine(2, "Archived Recipe is kept here.", "Archived Recipes are kept here.")).toBe("2 Archived Recipes are kept here.");
  });
});
