# AI Web Notes

Conventions of the management interface (`web/`) that no single file states.

## Components

- Add shadcn/ui components with `npx shadcn add`, which writes them to `web/src/components/ui/` (`web/components.json`).
- A few choices in one row are a `Segmented` (`web/src/components/segmented.tsx`); in the dark theme its chosen item has a border at 3:1 or more against the track, which a fill can't reach without dimming its text, and `contrasts` (`e2e/support/layout.ts`) measures it (#751).
- A message of what came of something asked of a Machine, shown where it was asked (a Software Action's, a Settings Edit's), is a `StatusAlert` (`web/src/components/status-alert.tsx`): pending ones have no close button, a plain success goes by itself after 8 s unless hovered, focused or its tab is hidden, and the rest stay until dismissed.

## Naming a Bean Batch

- A page names a Bean Batch through `web/src/lib/batch-name.ts` and `web/src/components/batch-name.tsx` alone, never by joining its Bean and roast date itself (#732).
- The forms are in a line (`BatchInLine`), in a table's cell or over any second line (`BatchCell`), where its Bean is already said (`BatchOfBean`), and in words (`batchWords`), for a dialog, an option of a select and an accessible name.
- A date Decaid recorded as a day is written by `recordedDayText`, which reads the day from its text, so no time zone moves it; `recordedDayWithYear` where the date is itself the value shown.
- The day is as the browser's locale writes one, "17 Nov" or "Nov 17", as `dayText` writes a weight line's.

## Picking a Bean Batch

- A batch is picked with `BatchPicker` (`web/src/components/batch-picker.tsx`) alone, never a `Select` of batches: the Recipe form, the copy dialog, the Change batch dialog and the Shots list's Bean Batch filter each give it their own groups of options (#733).
- Its list opens in the page's own flow, under the field, not in a portal: a list portalled out of a dialog can't be scrolled by the wheel, and one positioned over a dialog's scrolling content is clipped by it.
- While its list is open, or, where its list is always in view as in the Change batch dialog, while something is typed, it hears Escape on `window`, as the key goes down, and stops it there, so a dialog or popover around it, which listens on the document, stays open.
- An option's accessible name is its `aria-label` (`optionName`): the batch in words, then its note and its weight. A spec reads its options with `expectOptions` (`e2e/support/locators.ts`).

## List views

- Every Library list, and the accounts table, opens on what is current and has the rest in a second view (#738): split it with `listViews` (`web/src/lib/list-views.ts`) and draw its toolbar with `ListToolbar`, or `ViewControl` alone (`web/src/components/list-toolbar.tsx`), never a filter or checkbox of its own for Archived items.
- The address keeps the view as `view` and the search as `q`; a list opened without `view` is on the first, and the control is not drawn while the second would be empty unless the address asks for it.
- A search looks only in the view shown, and `elsewhere` links to the other view where it has matches too.
- The count and the `elsewhere` link are one `role="status"` line, so a screen reader hears the other view's matches as it types; a search that finds nothing says "No Bean matches" there (`countText`), and the page draws no second line saying so (#751). The line is in the page before anything is typed, empty and `sr-only`, as a live region inserted with its message may not be announced; don't render it only once there is a count.
- The view control names each choice as a view and its count, "Archived, 2 items" (`viewChoiceName`), its text being "Archived 2" (#751).
- The confirmation before Archive takes the Recipes that still name the item as `naming` (`ArchiveButton`, `ArchiveDeleteMenu`), and lists them under what it said before (`StillNamedBy`, #739): pass it for every kind a Recipe names, and `undefined` recipes where the server sent none.
- A filter that offers Library items for history, as the Shots list's do, lists the Archived ones last under a group headed Archived, before the choice for none, and draws no group where none is (#739).
- The current view names nothing Archived, so a list has no column whose only content is that badge. An Archived item is still named where history names it: its own page, a Shot, a History, a Recipe that uses it.
- The Beans list's Batches and Remaining in all cells are worded by `beanBatchesCells` (`web/src/lib/remaining-weight.ts`) from the Bean's `batchesAtLocation` and `totalRemainingWeight`, which the server counts (#764): the page adds up no batches, and reads no `GET /bean-batches`. The previous release's server sends neither (ADR-0025), and both cells then show a dash.
- The Bean Batches list's second view holds what `batchDone` says is done: Archived, of an Archived Bean, which the list reads from `GET /beans` as a batch's row doesn't say it, or at no Location.
- A row's Restore (`useRestore`, `RestoreButton`) is for whoever restores the item on its page, by the same route, and shows a refusal over the list as the page does, or which item it restored, focused as the row's button leaves, until the address changes.

## Archived items

- An Archived item is listed only where someone asked for Archived items, and is still named where history names it (#740): a list inside another page, as a Location's Recipes and a Bean's Batches are, keeps its Archived or finished rows behind one line at its foot with `HiddenRows` (`web/src/components/archived.tsx`), closed each time the page opens, never among the rest with a badge.
- An Archived item's page leads with `ArchivedBanner`, under its name and above its cards, which holds the page's only Restore: draw no Archived badge beside the name, no Restore among the page's buttons or in its More menu, and no note about being Archived in a card, as the banner says it. Its link back is `ListBack`, which leads to its list's Archived view while it is Archived.
- When an item was Archived and by what are worded by `web/src/lib/archived.ts` alone (`archivedLine`, `archivedByText`, `batchStatus`), from `archivedAt` and `archivedBy`, which the previous release's server sends neither of (ADR-0025): each line then says "Archived" with no day and no name, and the Archived column a dash.
- An Archived view's Archived column is `ArchivedHead` and `ArchivedCell`, and below `sm` they draw nothing and `ArchivedUnder` writes the same under the item's name, so a row's Restore stays in view on a phone; only one of the two is in the page at a time. The view is ordered by `latestArchivedFirst`.
- A Profile's Versions, every item's History and the Shots lists are history, and name an Archived item as they always did.

## Trend marks

- A Trend's marks (#733) are HTML drawn over the chart, placed by `lineX` from `PLOT` in `web/src/lib/shot-trend.ts`, which the chart's axes take their sizes from too: change the value axis's width, the chart's margins or the time axis's padding or height there, never on the chart alone.

## Pure modules

- A module in `web/src/lib/` imports another by a relative path (`./batch-name`): Vitest's `web` project resolves no `@/` alias at run time, and only types come through `@/lib/api`.

## Page width

- Every page is at most 1152 px wide, and a Draft's alone grows to 1600 px, the header with it (`web/src/pages/Shell.tsx`).
- From a 1500 px window a Draft's steps and Trial Shots are a rail left of the graph, and under it in a narrower one (`web/src/pages/DraftPage.tsx`).

## Profile graph

- What the graph writes in its plot is placed by `web/src/lib/profile-graph-layout.ts` (`clearest`, `placeLabels`, `besideLine`, `movedLeft`) against what is already there: other text, the curves, and a Draft's handles, their tags and the bracket (`handleBox`, `placeTags`). Text added to the plot goes through it too, rather than at a fixed place.
- A handle's tag is HTML over the graph, sized and placed by `placeTags`; the bracket's sits in the gap under the pressure lane, as the band names and outcomes fill the margin above the plot.
- The axes' numbers keep clear of what is drawn near them: a lane writes as many values as fit at its height without touching (`laneTicks`), a Draft's point handles stand inside the plot (`pointInPlot`), the lanes' values end `LANE_VALUES_GAP` left of the plot, clear of a bracket on its edge, and the cup row's names are held right of them.
- `graphClashes` (`e2e/support/graph-text.ts`) lists each piece of the graph's text drawn over another, or under a handle, its tag or the bracket; a spec that draws a new state of the graph expects it empty.

## Tabs

- A link that replaces part of a page, as a Machine page's tabs do, passes its click to what `useKeptScroll` (`web/src/lib/use-kept-scroll.ts`) returns, so the page doesn't shrink under a reader scrolled down while the new part loads.
- The component that calls `useKeptScroll` is held on Back and Forward too, with nothing passed: the hook notes where each history entry was scrolled while the component is mounted, and holds the page that tall in the render that returns to one.

## Phone width

- Every page fits a phone's width, which `e2e/phone-width.spec.ts` checks.
- Below `md` the accounts table has Name and Actions alone, the email, role and when deactivated under the name and the buttons stacked, so no row's buttons are behind a sideways scroll (#751); its Actions cell is drawn at either width, so a dialog open from it outlives a phone turning.
- A table's bordered wrapper that is a grid item takes `min-w-0`, so the table scrolls in its own container rather than widening the page.
- A Library item's History keeps its Changed column at least 16 rem wide (`CHANGED`, `web/src/components/item-history.tsx`), so in a narrow card the table scrolls sideways rather than breaking each value to a letter a line.
- Below `md` (`useNarrowScreen`, `web/src/lib/use-screen.ts`) a Machine's Software tab renders lists in place of its tables, and its buttons at the default size. At either width a row keeps the same buttons (approving a plugin's update, its settings, making a Skin the default) and has the rest in a menu at its end (#678), whose dialogs open from `ConfirmDialog` or with their state held by the menu (`useMenuDialog`), and a row with nothing for the menu has none; `expectTabFits` in `e2e/phone-width.spec.ts` checks nothing in its cards reaches past them or scrolls sideways.

## Specs

- `npm run build -w web` (`vite build`) does not type-check, so a page naming a function an edit deleted still builds, and a spec then only times out on a blank page. Run `npm run typecheck -w web` after a scripted edit to `web/`, and when a spec fails with nothing on the page, print `page.on("pageerror")`.
- Playwright's `toHaveAccessibleDescription` is its own calculation and can differ from the browser's, so a spec that pins an exact description can pin what no screen reader says.
- Playwright's `click()` scrolls an element out of view into view first, which moves `scrollY`; a spec of scrolling scrolls so the target is still in view, then clicks it plainly.
- Whether a ctrl- or cmd-click opens another page varies by platform and build: CI's Linux Chromium opened none where macOS did. A spec of one stops the browser's own opening with a once-only `click` listener on `window`, which runs after the page's handlers, and checks the page stayed, as `e2e/machine-page.spec.ts` does.

## MCP parity

- The Overview reads only what the REST API already gives, so the MCP endpoint has no tool of its own for it.
- The Questions page and a Question's page are one tool, `find_questions`: the list's filters, each Location's totals with every page, a Conversation whole by `conversationId`, and with `details` what a Question's page adds, its tool calls, House Guidance and Shot in the graph.
