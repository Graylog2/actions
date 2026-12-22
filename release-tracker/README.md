Release Tracker Action
======================

The "release-tracker" action is a [composite action](https://docs.github.com/en/actions/creating-actions/creating-a-composite-action)
that runs when a PR merges into `master` or a version branch. It posts one comment on each issue the PR names,
saying which release delivers it:

```markdown
<!-- release-tracker -->
Delivered in release: 7.3.0, 7.1.14

- 7.3.0: Graylog2/graylog2-server#28642
- 7.1.14: Graylog2/graylog2-server#28679
```

Each issue gets one comment. A later merge for the same issue, such as a backport, updates that comment.
A re-run of the job changes nothing.

## How it works

1. **Merged PRs.** The caller runs on `workflow_run`, after a workflow that every branch already runs on push.
   The event names only the push's head commit, so the action measures the push from the head of the
   previous run of that workflow on the same branch. That catches a stack of PRs, which lands as several
   commits in one push. For each commit, it takes the PR that was merged as exactly that commit, whatever
   the PR's base branch. Commits that no PR merge made, such as release commits, are ignored. If the earlier
   runs can't be listed, or the push isn't a plain run of up to 50 commits, it checks only the head commit,
   with a warning.
2. **Release.** For each PR, it reads the project's own `<version>` from `pom.xml` at the merge commit. If
   the version is `X.Y.Z-SNAPSHOT`, the release is `X.Y.Z`. Any other version means the merge landed on a
   release commit, so it logs a warning and writes nothing for that PR. On the default branch, if branch
   `X.Y` already exists, the version branch was cut and the pom not yet bumped; that PR ships in a later
   release, so it is skipped with a warning too.
3. **Issues.** It collects the issues from two places:
   - the `issues` of the `changelog/unreleased/*.toml` files the PR **added**. A bare `N` means the PR's own
     repo, and `repo#N` means a repo of the same owner;
   - the PR's closing references (`Fixes #N`).

   If none of those resolve and the push went to a branch other than the default branch, it looks for a
   backport line in the PR body and uses the issues of the original PRs. A backport line starts, after any
   Markdown markers, with the backport bot's `Note: This is a backport of #N to` (in any case, with `#N and
   #M` for several PRs) or a manual form such as `Backport of #N`, `Backport of owner/repo#N`, `Backport of
   https://github.com/owner/repo/pull/N`, `7.2 backport of #N` or `Backporting #N`. Only PRs in the same
   repo count, refs after " to " are ignored, and each original PR must have been merged into the default
   branch.

   If the closing-references query fails without returning any data, the job fails after the rest is
   written, because those are the issues the merge closes.
4. **Write.** For each issue, it reads every comment that starts with `<!-- release-tracker -->` and that
   `bot-login` wrote, adds the release and the PR, and writes the result to the oldest of them, deleting the
   others. Runs in the server and enterprise repos can write to the same issue at once, so after writing it
   waits 10 seconds, reads the comment again, and repairs it if another run changed it. It gives up on an
   issue after three writes.

   Refs it cannot resolve, issues in repos the App is not installed on, and issues that don't exist or were
   deleted are skipped with a warning. Any other failure, including a missing permission or a rate limit,
   fails the job after every issue has been tried. A write that another run made moot, such as deleting a
   duplicate that is already gone, is not a failure.
5. **Summary.** It writes a job summary with one row per issue. In dry-run, the log shows the line it would
   add to each issue, not the whole comment, because a comment can name PRs in private repos.

The action never checks out or runs code. It reads files through the API at the merge commit, which is
already on a protected branch.

## Usage

Add the following workflow to `.github/workflows/release-tracker.yml` on the repository's **default branch
only**. `workflow_run` always runs the default branch's copy of the workflow, for pushes to any branch, so
version branches don't need a copy.

```yaml
name: "Release Tracker"

# Runs after "Request a dispatched main branch build" starts for a push. That
# workflow already exists on master and every version branch; a pull_request
# trigger would need this file on every version branch instead. If that
# workflow is renamed, update the name here, or the tracker silently stops.
on:
  workflow_run:
    workflows: ["Request a dispatched main branch build"]
    types: ["requested"]
    branches: ["master", "[0-9]+.[0-9]+"]

permissions: {}

# No concurrency group: GitHub keeps only one pending run per group and
# cancels the rest, which would drop merges. The action repairs concurrent
# edits of a comment itself.

jobs:
  track:
    if: "github.event.workflow_run.event == 'push'"
    runs-on: "ubuntu-slim"
    # GITHUB_TOKEN lists the earlier runs of the triggering workflow; the App token writes the comments.
    permissions:
      actions: "read"

    steps:
      - id: "app-token"
        uses: "actions/create-github-app-token@v3"
        with:
          app-id: "${{ vars.ISSUE_GUARD_APP_ID }}"
          private-key: "${{ secrets.ISSUE_GUARD_PRIVATE_KEY }}"
          owner: "Graylog2"
          # No repositories list: the App's installations decide where comments go.
          permission-issues: "write"
          permission-contents: "read"
          permission-pull-requests: "read"

      - uses: "Graylog2/actions/release-tracker@main"
        with:
          github-token: "${{ steps.app-token.outputs.token }}"
          bot-login: "${{ steps.app-token.outputs.app-slug }}[bot]"
          dry-run: "true"
```

## Configuration

### Inputs

- `github-token` (required): A token that can read the PR's repo and write issue comments in every repo the
  PR's issues live in. Use a GitHub App installation token with Issues read/write, Contents read and Pull
  requests read. Comments only go to repos the App is installed on.
- `actions-token` (default `github.token`): A token that can list this repo's workflow runs. With the
  default, the calling job needs `permissions: actions: read`.
- `bot-login` (required): The login the token comments as, such as `my-app[bot]`. Only comments by this
  user are updated, so nobody else can plant a tracker comment.
- `dry-run` (default `false`): If `true`, log the line it would add to each issue and write nothing.

## Development

The logic is plain Node.js with no dependencies. Pure functions are in `src/lib.js`, API calls in
`src/run.js`. Run the tests with:

```shell
cd release-tracker
npm test
```
