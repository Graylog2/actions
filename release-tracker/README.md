Release Tracker Action
======================

The "release-tracker" action is a [composite action](https://docs.github.com/en/actions/creating-actions/creating-a-composite-action)
that runs when a PR merges. It posts one comment on each issue the PR names, saying which release delivers it:

```markdown
<!-- release-tracker -->
Delivered in release: 7.3.0, 7.1.14

- 7.3.0: Graylog2/graylog2-server#28642
- 7.1.14: Graylog2/graylog2-server#28679
```

Each issue gets one comment. A later merge for the same issue, such as a backport, updates that comment.
A re-run of the job changes nothing.

## How it works

1. **Release.** It reads the project's own `<version>` from `pom.xml` at the merge commit. If the version is
   `X.Y.Z-SNAPSHOT`, the release is `X.Y.Z`. Any other version means the merge landed on a release commit,
   so it logs a warning and writes nothing.
2. **Issues.** It collects the issues from two places:
   - the `issues` of the `changelog/unreleased/*.toml` files the PR **added** (a bare `N` means the PR's own repo);
   - the PR's closing references (`Fixes #N`).

   If both are empty and the PR body says `backport of #N`, it uses the issues of PR #N.
3. **Write.** For each issue, it finds the comment that starts with `<!-- release-tracker -->` and that
   `bot-login` wrote, adds the release and the PR, and creates or updates the comment. Refs it cannot resolve,
   and issues in repos the token cannot reach, are skipped with a warning. Any other failure fails the job
   after every issue has been tried.
4. **Summary.** It writes a job summary with one row per issue.

The action never checks out or runs code from the PR. It reads files through the API at the merge commit.

## Usage

Add the following workflow to `.github/workflows/release-tracker.yml` in your repository.

```yaml
name: "Release Tracker"

# pull_request_target, so that merged fork PRs also get the App secrets.
# This is safe only because no step checks out or runs code from the PR:
# do NOT add actions/checkout to this workflow.
on:
  pull_request_target:
    types: ["closed"]
    branches: ["master", "[0-9]+.[0-9]+"]

permissions: {}

# Runs in one repo wait for each other, so two backports merged together
# don't overwrite each other's edit of the same comment.
concurrency:
  group: "release-tracker"
  cancel-in-progress: false

jobs:
  track:
    if: "github.event.pull_request.merged == true"
    runs-on: "ubuntu-slim"

    steps:
      - id: "app-token"
        uses: "actions/create-github-app-token@v3"
        with:
          app-id: "${{ vars.ISSUE_GUARD_APP_ID }}"
          private-key: "${{ secrets.ISSUE_GUARD_PRIVATE_KEY }}"
          owner: "Graylog2"
          # No repositories list: the App's installations decide where comments go.

      - uses: "Graylog2/actions/release-tracker@main"
        with:
          github-token: "${{ steps.app-token.outputs.token }}"
          bot-login: "${{ steps.app-token.outputs.app-slug }}[bot]"
          dry-run: "true"
```

## Configuration

### Inputs

- `github-token` (required): A token that can read the PR's repo and write issue comments in every repo the
  PR's issues live in. Use a GitHub App installation token; the App needs Issues read/write, Contents read
  and Pull requests read.
- `bot-login` (required): The login the token comments as, such as `my-app[bot]`. Only comments by this
  user are updated, so nobody else can plant a tracker comment.
- `dry-run` (default `false`): If `true`, log the comments it would write and write nothing.

## Development

The logic is plain Node.js with no dependencies. Pure functions are in `src/lib.js`, API calls in
`src/run.js`. Run the tests with:

```shell
cd release-tracker
npm test
```
