# Rollback runbook

What to do when something that shipped is wrong. Pick the section for what broke, do the first step, then read on only if it did not help.

**Before anything else: if a boat is in the water and misbehaving, stop the boat first.** Press Esc in the dashboard (stop output, neutral, disarm), or use the hardware kill switch. Everything below is about the software, and none of it is faster than the kill switch.

| What is wrong | Go to |
|---|---|
| The dashboard at mission.haav.build is broken or blank | [Dashboard](#dashboard-missionhaavbuild) |
| The page says the daemon is too old, or newer than the page | [Version mismatch](#the-page-refuses-to-start-output-protocol-mismatch) |
| `mission_daemon` misbehaves after an update | [Daemon](#daemon-mission_daemon) |
| A deploy failed in GitHub Actions | [Failed deploy](#a-deploy-failed) |

## Dashboard (mission.haav.build)

Merging to `main` deploys the site (`.github/workflows/deploy-mission.yml`, Cloudflare Pages project `haav-mission-control`). Cloudflare keeps every earlier deployment, so going back is a promotion of an old one, not a rebuild.

### Fastest: roll back in the Cloudflare dashboard (about one minute)

1. Cloudflare dashboard → **Workers & Pages** → **haav-mission-control** → **Deployments**.
2. Find the last deployment that worked (the commit message and time are shown; production deployments are on branch `main`).
3. Open its **⋯** menu → **Rollback to this deployment**, and confirm.
4. Hard-refresh <https://mission.haav.build> (Cmd/Ctrl+Shift+R) and check the Backend readout turns green with a daemon running.

This changes what the site serves. It does **not** change `main`: the next merge deploys `main` again and replaces the rollback. So do step "Fix `main`" below before anyone merges, or tell the team not to merge until it is done.

You need a Cloudflare account with access to the project. The deploy token in GitHub (`CLOUDFLARE_API_TOKEN`) is for CI and should not be copied to laptops.

### Fix `main` so the rollback sticks

1. `git revert -m 1 <merge commit of the bad pull request>` (or `git revert <sha>` for a plain commit) on a new branch.
2. Open a pull request. CI runs the same checks as any PR (web checks, daemon build and tests).
3. Merge it. That deploys the reverted site.

### Redeploy an older commit from GitHub, no Cloudflare login

1. Create a branch at the good commit and push it: `git push origin <good-sha>:refs/heads/rollback-<date>`.
2. GitHub → **Actions** → **Deploy Mission to Cloudflare Pages** → **Run workflow** → choose branch `rollback-<date>`.
3. The workflow checks out that branch, runs its checks, and deploys it as production.

The workflow's own checks (`tsc`, `eslint`, `npm test`, build, header check) run on that old commit too. If one of them fails there, use the Cloudflare dashboard rollback above instead.

### Look at a deploy before it goes live

Every pull request gets a preview at `https://pr-<number>.haav-mission-control.pages.dev` (the CI "Preview deploy" job posts the link on the PR). Open it, point it at a daemon running with `--sim`, and check the page before merging. The preview is the same static site; it never touches a boat unless you run a real daemon on your laptop.

### Check what is live

- Headers: `curl -sI https://mission.haav.build | grep -i -E 'content-security-policy|x-frame-options'`
- The page's protocol: the Backend readout and the banner say if it and the daemon disagree.
- If the dashboard is blank and the browser console shows `Content Security Policy` violations, a new inline script is not in the generated `_headers`. CI's "Check the generated headers" step is there to catch that; roll back as above and fix `web-control/scripts/write-headers.mjs`.

## Daemon (mission_daemon)

The daemon runs on a laptop, not on a server, so there is nothing to roll back centrally. Each teammate runs the binary they downloaded.

1. GitHub → **Releases** → pick the previous `daemon-v*` release, download the zip for your OS (`mission_daemon-macos-arm64`, `-windows-x64`, `-linux-x64`).
2. Stop the running daemon (Ctrl+C), replace the binary, start it again as in `daemon/README.md`.
3. Reload the dashboard. If the daemon is older than the page expects, see the next section.

If the **page** is what needs to go back, roll the dashboard back, not the daemon.

To publish a daemon release, push a tag: `git tag daemon-v0.3.0 && git push origin daemon-v0.3.0`. The Build mission_daemon workflow builds all three platforms and attaches them.

## The page refuses to start output (protocol mismatch)

The daemon announces a protocol number in its first message (`proto` in `hello`; `PROTOCOL_VERSION` in `daemon/src/main.cpp` and `web-control/lib/daemon-client.ts`). If it does not match the page's, the page disables output and says why in the banner and on the Output tile. Arm, disarm, stop and Esc keep working, so the boat can always be made safe.

| Banner says | Meaning | Fix |
|---|---|---|
| "too old for this page (it does not report a protocol version)" | The daemon predates the version field | Download the latest daemon release, restart it |
| "speaks protocol N but this page needs M" (N < M) | Older daemon | Update the daemon |
| "newer than this page" | The daemon is newer than the page the browser cached | Hard-refresh the page; if the live site is behind, deploy it |

When you change a message or command so that the other side cannot ignore it, bump `PROTOCOL_VERSION` in **both** files in the same pull request, and release the daemon **before or together with** merging the page change. Merging first locks out everyone on the old daemon until they update.

## A deploy failed

GitHub → **Actions** → the failed run → open the failing step.

- **Typecheck, lint, tests, headers check:** the site was not touched; production is still the previous deployment. Fix forward in a new pull request.
- **Build static export** failing on a network fetch: the build should not need the network apart from `npm ci` (fonts are self-hosted). Re-run the job once; if it repeats, look at the log.
- **Deploy to Cloudflare Pages** failing: check the repository secrets `CLOUDFLARE_API_TOKEN` (needs *Cloudflare Pages: Edit*) and `CLOUDFLARE_ACCOUNT_ID`, then re-run. Production keeps serving the last good deployment meanwhile.

A failed deploy never replaces the live site with a half-built one: Cloudflare Pages only switches production when an upload completes.
