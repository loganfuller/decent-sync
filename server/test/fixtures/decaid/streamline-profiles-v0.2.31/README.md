# Streamline v0.2.31's profile saves on Decaid v0.9.3

What Streamline v0.2.31's profile editor and profile list do to Decaid
v0.9.3's profiles, for decent-sync #737, which reads a tablet's report of
its profiles as ADR-0038 has it: a Save as a new version, a Save As New as a
separate Profile, a Reset as a return. `../streamline-profiles-v0.2.34/`
holds the same steps recorded with Streamline v0.2.34, the latest release.

`profile-saves.json` holds `decaid` and `streamline`, the versions as
`GET /info` and Streamline's `src/version.js` gave them; `steps`; `profiles`;
and `bundledLeftOut`. A step is `{before, exchanges, after}`:

- `before` and `after`: Decaid's profile list, `GET
  /profiles?includeHidden=true` as the plugin reads it, hidden and deleted
  records included, just before the step and 2.5 s after its last tap.
- `exchanges`: every request Streamline's page sent to Decaid's profiles
  routes during the step but its reads of the list, each with the status and
  body Decaid answered, and `sentAt` and `answeredAt`, in ms from the step's
  start by the recording host's clock. Reset's read of a profile's lineage
  is kept, as its picker lists what it answers.

Two shorthands keep the file small. Of Decaid's 94 bundled records only the
one the run saves over is in the lists: the other 93, counted in
`bundledLeftOut`, were the same in every list. And a record's `profile`, in
a list or an answer, is `{"$profile": "<the record's id>"}`, one copy of
each kept in `profiles` by that id, as no step changes the profile a record
holds.

| Step | What was tapped |
|---|---|
| `saveOverBundled` | Decaid's bundled `80's Espresso` opened from the profile list's EDIT, the first step card's + tapped, which inserts a step after it, and SAVE |
| `save` | The Profile that made, opened the same way, a step inserted, and SAVE |
| `saveAgain` | The Profile that made, the same |
| `saveAsNew` | The Profile that made, opened, the title `Fixture Save As New` typed, a step inserted, and SAVE AS NEW |
| `duplicate` | Duplicate, from that Profile's row's menu, which a long press opens on a tablet and a right click opened here |
| `duplicateEdited` | The duplicate opened, two steps inserted, and SAVE |
| `reset` | That Profile selected in the list, RESET, the first version in the picker (the one before it), Confirm, and the confirmation |
| `hide` | Hide, from the row's menu of the Profile the Reset restored |
| `delete` | The Save As New's Profile selected, and the list's delete, confirmed |

## How they were recorded

They were recorded on 2026-11-28 between 16:40 and 16:42 (UTC) by Decaid's
v0.9.3 Linux arm64 release (`decaid-linux-arm64-0.9.3.tar.gz`, SHA-256
`6df61c82f46ae864a985b4d3deb71fa522b328c2a6abce7f61c08dcccbfcd1c6`, as
`decaid-0.9.3-SHA256SUMS.txt` names it; `GET /info` answers `0.9.3+3265`,
commit `1d74fbf7`), run headless in a throwaway Ubuntu 24.04 container with
`TZ=UTC`, as `../simulated-devices-v0.9.2/README.md` describes, with its
simulated machine and scale, its data new, and its port 8080 published to
the host's `localhost:8080`, which Streamline names. Streamline v0.2.31 is
its repository's files at the tag (`git archive v0.2.31`), served as static
files at `http://localhost:13999/` by `python3 -m http.server`.

`record.mjs` drove Streamline's own pages in Playwright's headless Chromium
(`@playwright/test` 1.63.0) with Node v26.13.0, from the repository root:
`node server/test/fixtures/decaid/streamline-profiles-v0.2.31/record.mjs
server/test/fixtures/decaid/streamline-profiles-v0.2.31/profile-saves.json`.
It taps what a barista taps: nothing calls a function of Streamline's in
the page but the router's `loadPage`, which opens the profile list as the
main page's profile button does. Before the pages open it sends `PUT
/machine/state/idle`, not recorded, as Streamline covers its page while the
machine sleeps. The pages could reach no address but Decaid's and
Streamline's. The run was the first on its fresh Decaid and took one
minute.

The profile is Decaid's bundled one and the title typed was made up. The
simulated machine names no real hardware, and nothing of the host's is in
the file, so nothing is scrubbed. As recorded, the file was made smaller as
above. Nothing else was changed.

## What they show

- **A Save is two calls, the create first.** `POST /profiles` with the
  edited profile and `parentId` the record it was opened from, then `PUT
  /profiles/{that id}/visibility` `{"visibility": "hidden"}` (`save`,
  `saveAgain`). Decaid answered the create with a new record, visible, its
  `createdAt` and `updatedAt` the same. The record it was saved from then
  holds `visibility` `hidden` and a later `updatedAt`: 21 ms after the new
  record's `createdAt` in `save`, and 20 ms in `saveAgain`. The two are
  separate requests, the second sent 2 ms after the first was answered, with
  nothing joining them, so a
  read of the list between them holds the new record beside the old one,
  still visible.
- **A Save As New is the create alone,** under the title typed, with the
  same `parentId` (`saveAsNew`). The record it was saved from is not
  touched.
- **A save over a bundled Profile is the create alone too,** under the
  bundled Profile's own title, with the bundled record as `parentId`
  (`saveOverBundled`). The bundled record stays visible.
- **Duplicate sends Decaid nothing** (`duplicate`): Streamline keeps the
  copy as a draft of its own. Saved once its steps are changed, it is a
  create with `parentId` the record that was duplicated, under that
  record's title with ` (2)` after it, and nothing else (`duplicateEdited`).
- **Reset deletes the current record, then shows the earlier one.** `DELETE
  /profiles/{id}`, which leaves the record with `visibility` `deleted`, then
  `PUT /profiles/{earlier id}/visibility` `{"visibility": "visible"}`
  (`reset`), 17 ms apart by the two records' `updatedAt`. Nothing is
  created.
- **Hide and delete are one call each,** on the one record (`hide`,
  `delete`).
- **Times.** Decaid writes `createdAt` and `updatedAt` in the tablet's
  local time with no offset, to the microsecond. A change of visibility sets
  `updatedAt` and leaves `createdAt`.

`server/test/profile-readings.test.ts` reads each step's lists as a
tablet's report, and `PROFILE_SAVE_WINDOW_MS` in
`server/src/library/profile-intake.ts` is set from the two saves here and
the two in `../streamline-profiles-v0.2.34/`.
