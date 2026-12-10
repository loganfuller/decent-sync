# Pull requests

Open a pull request only when asked (`AGENTS.md`). Its description says what changed and why, how it was verified, and what it does not cover. It also names the documentation pages the change updated, or says that the change alters nothing their readers would notice (`AGENTS.md`, Documentation), so a reviewer can check the pages against the change. Its CI run is the change's full test run: before pushing, run what covers the change (`docs/AI_BUILD_NOTES.md`, Running a subset), and after each push read the run of the commit just pushed, checking its head commit is that one. A pull request that conflicts with `main` gets no run at all, so a green run listed may be an older commit's: check `gh pr view <number> --json mergeable`, and if it is `CONFLICTING`, merge `origin/main` into the branch and push. Keep a pushed branch current by merging, not rebasing: rewriting a pushed branch needs the owner's approval.

Branch protection on `main` requires CI's `ci` check, which passes once every other job has, and binds admins. On a pull request that changes only docs (anything under `docs/`, and Markdown other than `UPGRADING.md` and any in `decent-sync.reaplugin/`, which the plugin ZIP packs), every job but `changes`, `site` and `ci` skips, so its run passes once the Markdown's relative links resolve (`npm run check:docs`) and the documentation site has built and passed its tests. A cancelled run on an older commit was superseded by a newer push, not failed: read the newest run.

A failure in a test the change doesn't touch, of behaviour it doesn't change, may be a flake. File it before re-running, so it is fixed rather than re-run until it passes:
- Search the issues for the test's file (`gh issue list --state all --search "<file name>"`).
- If no open issue covers the failure, file one titled `Flaky test in <file>: <what fails>` and labelled `bug` and `needs-triage`. Give the test, the run id and attempt, and the failing assertion as the log shows it. If only a closed issue covers it, add the run there in a comment instead, and leave reopening it to the owner.
- Then re-run the failed jobs (`gh run rerun <id> --failed`), and say in the pull request that you did, naming the issue.
- Re-run only the newest commit's run. A pull request's runs share one concurrency group, so re-running an older commit's jobs cancels the newest run; that run covers the test anyway.

A failed run on `main` is handled the same way, by whoever sees it.

## Screenshots

A pull request that changes the management interface shows the change in screenshots, embedded in its description under a `## Screenshots` heading placed before the verification section. A line before each image says what it shows, and one line at the top says how the data was seeded and which commit they show. They are in the description from the moment the pull request is opened, not added after review.

### Taking them

- Seed the data as Seam 2 does: a fresh test server with simulated tablets running the built plugin (`docs/AI_BUILD_NOTES.md`). Never use a real server or the test tablet. Use made-up hardware ids, and keep tokens, link secrets and session cookies out of view.
- Write a scratch Playwright spec that drives the pages and calls `page.screenshot`, for example `e2e/zz-screenshots.spec.ts`. Never commit it. Keep it in the worktree, untracked, until the pull request merges, so a review that changes the interface can take them again.
- Use a 1280 x 800 viewport, and `fullPage: true` for pages. Dialogs animate open, so wait about 600 ms after one appears before capturing it.
- Show each state a reviewer needs, such as the page before and after an action, a confirmation, and what Staff see compared with Admins.
- Open each image and check it before publishing: no half-faded dialogs, raw values or secrets.

### Hosting and embedding them

GitHub's API cannot attach images to a pull request description, so the images go in the repository, on a branch of their own and never on the pull request's branch, so they do not reach `main`. Pushing that branch publishes the images, so it needs the same request as opening the pull request.

1. Make one commit holding only the PNGs, at its root, on an orphan branch named `pr-assets/<pull request number>`, and push it:

   ```sh
   A=$(mktemp -d) && cd "$A" && git init -q && git checkout -q --orphan pr-assets/<number> \
     && cp <screenshot directory>/*.png . && git add -A \
     && git commit -q -m "Screenshots for the #<issue> pull request" \
     && git remote add origin https://github.com/loganfuller/decent-sync.git \
     && git push -q origin pr-assets/<number> && git rev-parse HEAD
   ```

2. Embed each image by that commit's id, which keeps working after the branch is deleted:

   ```md
   ![A Recipe's history with a Lost Edit](https://github.com/loganfuller/decent-sync/raw/<commit id>/1-recipe-history-lost-edit.png)
   ```

   Edit the description with `gh pr edit <number> --body-file <file>`, after reading the current one with `gh pr view <number> --json body --jq .body`.

3. To replace screenshots, such as after review changes the interface, push a new commit to the same branch and update the commit ids in the description.

The branch can be deleted once the pull request is merged. Pull requests #38 and #115 show the pattern.
