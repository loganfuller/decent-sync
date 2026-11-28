import { describe, expect, it } from "vitest";
import { batchDone, countText, foundText, listViews, matchToo, viewChoiceName, withView, wordsMatch } from "../src/lib/list-views";

const beans = [
  { name: "House Blend", archived: false },
  { name: "Guji Lantern", archived: true },
  { name: "Guji Natural", archived: false },
  { name: "Decaf Guji", archived: true },
  { name: "Old Roast", archived: true },
];
const archived = (bean: { archived: boolean }) => bean.archived;
const found = (search: string) => (bean: { name: string }) => wordsMatch([bean.name], search);

describe("wordsMatch", () => {
  it("finds each word in any part, ignoring case", () => {
    expect(wordsMatch(["Guji Lantern", "Roux Bakehouse"], "roux GUJI")).toBe(true);
    expect(wordsMatch(["Guji Lantern", null, undefined], "guji roux")).toBe(false);
  });

  it("matches everything while nothing is typed", () => {
    expect(wordsMatch([null], "")).toBe(true);
    expect(wordsMatch(["House"], "  ")).toBe(true);
  });
});

describe("listViews", () => {
  it("opens on what is current, and counts each view", () => {
    const views = listViews(beans, archived, found(""), false);
    expect(views.shown.map((bean) => bean.name)).toEqual(["House Blend", "Guji Natural"]);
    expect(views.counts).toEqual([2, 3]);
    expect(views.of).toBe(2);
    expect(views.elsewhere).toBe(3);
  });

  it("lists only the rest in the second view, with the same counts", () => {
    const views = listViews(beans, archived, found(""), true);
    expect(views.shown.map((bean) => bean.name)).toEqual(["Guji Lantern", "Decaf Guji", "Old Roast"]);
    expect(views.counts).toEqual([2, 3]);
    expect(views.of).toBe(3);
  });

  it("searches only the view shown, and counts the other view's matches", () => {
    const current = listViews(beans, archived, found("guji"), false);
    expect(current.shown.map((bean) => bean.name)).toEqual(["Guji Natural"]);
    expect(current.of).toBe(2);
    expect(current.elsewhere).toBe(2);
    const second = listViews(beans, archived, found("guji"), true);
    expect(second.shown.map((bean) => bean.name)).toEqual(["Guji Lantern", "Decaf Guji"]);
    expect(second.elsewhere).toBe(1);
    // Counts are of the views, not of the search.
    expect(second.counts).toEqual([2, 3]);
  });

  it("finds nothing here while saying what the other view has", () => {
    const views = listViews(beans, archived, found("old"), false);
    expect(views.shown).toEqual([]);
    expect(views.elsewhere).toBe(1);
  });
});

describe("withView", () => {
  it("names the second view and keeps the search", () => {
    expect(withView(new URLSearchParams("q=guji"), "archived").toString()).toBe("q=guji&view=archived");
  });

  it("names the first view by nothing", () => {
    expect(withView(new URLSearchParams("view=archived&q=guji"), null).toString()).toBe("q=guji");
  });
});

describe("matchToo", () => {
  it("counts one or several", () => {
    expect(matchToo(1, "Archived Bean", "Archived Beans")).toBe("1 Archived Bean matches too");
    expect(matchToo(3, "Archived Bean", "Archived Beans")).toBe("3 Archived Beans match too");
  });
});

describe("batchDone", () => {
  const at = [{}];
  const none = new Set<string>();
  it("is current while at a Location, not Archived, and of a Bean that is not", () => {
    expect(batchDone({ archived: false, bean: { id: "b" }, locations: at }, none)).toBeNull();
  });

  it("is finished at no Location", () => {
    expect(batchDone({ archived: false, bean: { id: "b" }, locations: [] }, none)).toBe("finished");
  });

  it("is its Bean's while that is Archived, wherever it is", () => {
    expect(batchDone({ archived: false, bean: { id: "b" }, locations: at }, new Set(["b"]))).toBe("bean-archived");
    expect(batchDone({ archived: false, bean: { id: "b" }, locations: [] }, new Set(["b"]))).toBe("bean-archived");
  });

  it("is Archived first, as that is what Restore undoes", () => {
    expect(batchDone({ archived: true, bean: { id: "b" }, locations: at }, new Set(["b"]))).toBe("archived");
  });
});

describe("countText", () => {
  it("counts what a filter found out of the view", () => {
    expect(countText(2, 12, "Bean", "Beans")).toBe("2 of 12 Beans");
    expect(countText(1, 1, "batch", "batches")).toBe("1 of 1 batch");
  });

  it("says once that nothing matches, rather than counting none", () => {
    expect(countText(0, 1, "batch", "batches")).toBe("No batch matches");
    expect(countText(0, 12, "Bean", "Beans")).toBe("No Bean matches");
  });
});

describe("foundText", () => {
  it("says nothing while the search is blank", () => {
    expect(foundText("", 2, 2, "Bean", "Beans")).toBeUndefined();
    expect(foundText("  ", 0, 2, "Bean", "Beans")).toBeUndefined();
  });

  it("counts once something is typed", () => {
    expect(foundText("guji", 1, 2, "Bean", "Beans")).toBe("1 of 2 Beans");
    expect(foundText("decaf", 0, 2, "Bean", "Beans")).toBe("No Bean matches");
  });
});

describe("viewChoiceName", () => {
  it("names a view and its count apart", () => {
    expect(viewChoiceName("Archived", 2)).toBe("Archived, 2 items");
    expect(viewChoiceName("Current", 1)).toBe("Current, 1 item");
    expect(viewChoiceName("Current", 0)).toBe("Current, 0 items");
    expect(viewChoiceName("Deactivated", 1, "account", "accounts")).toBe("Deactivated, 1 account");
  });
});
