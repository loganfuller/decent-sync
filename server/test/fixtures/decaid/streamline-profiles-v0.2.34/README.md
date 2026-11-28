# Streamline v0.2.34's profile saves on Decaid v0.9.3

What Streamline v0.2.34's profile editor and profile list do to Decaid
v0.9.3's profiles, for decent-sync #737: the steps of
`../streamline-profiles-v0.2.31/`, recorded the same way with the latest
Streamline release, in the same form. That folder's README says what
`profile-saves.json` holds, what each step tapped and how it was recorded.

Streamline v0.2.34 changes neither file that makes these calls: `git diff
v0.2.31 v0.2.34` of `src/modules/profile_editor.js` and
`src/modules/profile_selector.js` is empty. Each step sent the requests it
sent with v0.2.31, in the same order, and left the same records visible,
hidden and deleted. The record a Save was saved from was hidden 33 ms after
the new record's `createdAt` in `save` and 19 ms in `saveAgain`, and Reset's
two records were changed 15 ms apart.

## How they were recorded

They were recorded on 2026-11-28 between 16:41 and 16:43 (UTC), after
`../streamline-profiles-v0.2.31/`, by the same Decaid v0.9.3 release
(`GET /info` answers `0.9.3+3265`, commit `1d74fbf7`) in a new container,
its data new, with Streamline's files at the tag (`git archive v0.2.34`)
served at `http://localhost:13999/`:
`node server/test/fixtures/decaid/streamline-profiles-v0.2.31/record.mjs
server/test/fixtures/decaid/streamline-profiles-v0.2.34/profile-saves.json`.

Nothing names real hardware or a cafe, so nothing is scrubbed.
