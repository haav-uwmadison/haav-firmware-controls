# Branch protection for `main` (prepared, not applied)

Merging to `main` deploys mission.haav.build, so `main` should only change through a pull request that passed CI. This page holds the exact settings so that someone with admin rights can apply them in a few minutes. **Nothing here has been applied.** Apply it only after the CI workflow (`.github/workflows/ci.yml`) has run on `main` at least once, because GitHub can only require a check it has seen.

## Required status checks (job names)

From `.github/workflows/ci.yml`:

- `Web checks`
- `Daemon (Linux x64)`
- `Daemon (macOS Apple Silicon)`
- `Daemon (Windows x64)`

Not required: `Preview deploy` (it needs Cloudflare secrets and is skipped for fork pull requests). `Build mission_daemon` and `Deploy Mission to Cloudflare Pages` are separate workflows that run on push, not on pull requests, so they are not PR checks.

## Settings

GitHub → repository → **Settings** → **Branches** → **Add branch ruleset** (or classic rule) for `main`:

| Setting | Value |
|---|---|
| Require a pull request before merging | on |
| Required approvals | 1 (see the note on who can approve) |
| Dismiss stale approvals when new commits are pushed | on |
| Require review from Code Owners | on (after `CODEOWNERS` is added, below) |
| Require status checks to pass | on, with the four checks above |
| Require branches to be up to date before merging | on |
| Require conversation resolution | on |
| Block force pushes | on |
| Restrict deletions | on |
| Do not allow bypassing the above settings | on (admins included) — or leave bypass for admins if you want an emergency path; see the note |

## CODEOWNERS

Add `.github/CODEOWNERS` (not added by this pull request, because it would start requesting reviews from the listed people the moment it merges). Proposed content; replace the handles with the people who should review safety code:

```
# Safety-relevant code: arming, output, the daemon.
/daemon/                 @MarMar888 @aw-0 @rdrahozal
/web-control/lib/        @MarMar888 @aw-0 @rdrahozal
# The pipeline that deploys the site.
/.github/                @MarMar888 @aw-0 @rdrahozal
```

Every handle must have write access, or GitHub ignores the line.

## Who can approve today

Collaborators at the time of writing (read with `gh api repos/haav-uwmadison/haav-firmware-controls/collaborators`):

| Login | Permission |
|---|---|
| MarMar888 | admin |
| aw-0 | admin |
| rdrahozal | admin |
| whennen | write |
| patrickgrunklee | read |

The repository is not run by one person, so **requiring 1 approving review will not lock anyone out**: there are always other people who can approve. A pull request author cannot approve their own pull request, so every merge needs a second person. Three admins can approve each other's pull requests, which is the intent.

If the team ever shrinks to one writer, the approval requirement would block that person's own PRs. In that case lower "Required approvals" to 0 and keep the required checks, rather than letting an admin bypass the rule routinely.

## Notes

- GitHub Free for organisations does not offer rulesets or required checks on private repositories, but this repository is **public**, so they are available.
- Actions secrets are available to pull requests from branches in this repository (the preview deploy uses them) but never to fork pull requests. Anyone with write access can therefore run workflow code with those secrets. With branch protection on, the deploy token should be limited to *Cloudflare Pages: Edit* (as documented), and for stricter control move the two secrets into a GitHub **Environment** named `cloudflare-preview` with required reviewers, then add `environment: cloudflare-preview` to the preview job. That needs a repository setting change and is not done here.
- Under **Settings → Actions → General**, set "Workflow permissions" to read-only (the default here) and keep "Allow GitHub Actions to create and approve pull requests" off.
