# Branch protection for `main` (decided, not yet applied)

Merging to `main` deploys mission.haav.build, so `main` only changes through a pull request that passed CI. The team chose the settings below. **They are applied by an admin right after the pull request that adds `.github/workflows/ci.yml` is merged**: before that, `main` has no CI workflow to require, and requiring checks no pull request can produce would block every merge. Until then `main` is unprotected.

## What is enforced

| Setting | Value |
|---|---|
| Require a pull request before merging | on |
| Required approving reviews | **none** (0) |
| Require review from Code Owners | **off** |
| Require status checks to pass | on, with the three checks below |
| Require branches to be up to date before merging | on |
| Block force pushes | on |
| Block deletion of `main` | on |
| Applies to admins too | on (see "Emergencies") |

No approval is required, so anyone with write access can merge their own pull request once the checks pass. The pull request and the checks are the gate; review is by choice.

## Required status checks

Job names from `.github/workflows/ci.yml`, exactly as GitHub shows them:

- `Web checks`
- `Daemon (Linux x64)`
- `Daemon (Windows x64)`

**Not required, on purpose:**

- `Daemon (macOS Apple Silicon)` still runs on every pull request and its result is visible, but it is not required. GitHub's macOS runners keep stalling in the queue for 15 minutes or more (it has been cancelled with no steps run, then passed on a re-run), and a required check that never starts would block every merge. If the job fails, look at it before merging. Make it required later if the runner becomes reliable.
- `Preview deploy` needs the Cloudflare secrets and is skipped for pull requests from forks.
- The `Build mission_daemon` jobs (`Linux x64`, `macOS (Apple Silicon)`, `Windows x64`) are a separate workflow that builds release binaries only when `daemon/**` changes, so they cannot be required.

## Applying it

An admin, right after `ci.yml` is on `main`. (`ci.yml` runs on pull requests, not on pushes to `main`, so GitHub learns the check names from pull-request runs; the PR that adds it has already produced them.)

```sh
gh api -X PUT repos/haav-uwmadison/haav-firmware-controls/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "contexts": ["Web checks", "Daemon (Linux x64)", "Daemon (Windows x64)"] },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": 0, "require_code_owner_reviews": false, "dismiss_stale_reviews": false },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
```

Or in the web UI: **Settings → Branches → Add rule** for `main` with the table above. Check the result with `gh api repos/haav-uwmadison/haav-firmware-controls/branches/main/protection`.

Verify after applying: a direct `git push origin main` is rejected, a force push is rejected, and a pull request cannot be merged until the three checks pass and the branch is up to date.

## Emergencies

"Applies to admins too" means nobody can push straight to `main`, including admins. If CI itself is broken and a fix must go in, an admin can untick "Do not allow bypassing" (or remove the rule) for the length of the merge and put it back. To undo a bad deploy without touching `main`, use `rollback.md` (Cloudflare dashboard rollback).

## CODEOWNERS (not added)

No `.github/CODEOWNERS` is committed and Code Owners review is off. A CODEOWNERS file only matters when review is required, and committing one would start requesting reviews from the listed people. If the team later wants review on the safety code, add it together with the required-review setting. Proposed content:

```
/daemon/                 @MarMar888 @aw-0 @rdrahozal
/web-control/lib/        @MarMar888 @aw-0 @rdrahozal
/.github/                @MarMar888 @aw-0 @rdrahozal
```

Every handle must have write access, or GitHub ignores the line.

## Who has access

Read with `gh api repos/haav-uwmadison/haav-firmware-controls/collaborators` at the time of writing:

| Login | Permission |
|---|---|
| MarMar888 | admin |
| aw-0 | admin |
| rdrahozal | admin |
| whennen | write |
| patrickgrunklee | read |

## Notes

- Rulesets and required checks are available because this repository is **public**.
- Actions secrets are available to pull requests from branches in this repository (the preview deploy uses them) but never to fork pull requests. Anyone with write access can therefore run workflow code with those secrets. Keep the deploy token limited to *Cloudflare Pages: Edit*. For stricter control, move the two secrets into a GitHub **Environment** named `cloudflare-preview` with required reviewers and add `environment: cloudflare-preview` to the preview job. That is a repository setting change and is not done here.
- Under **Settings → Actions → General**, keep "Workflow permissions" read-only and "Allow GitHub Actions to create and approve pull requests" off.
