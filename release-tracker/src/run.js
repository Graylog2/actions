const {
  TRACKER_MARKER,
  parseProjectVersion,
  releaseFromVersion,
  parseChangelogIssues,
  resolveIssueRef,
  formatRef,
  parseBackportSources,
  parseTrackerComment,
  addDelivery,
  renderTrackerComment,
  escapeHtml,
} = require('./lib');

const CHANGELOG_ENTRY_RE = /^changelog\/unreleased\/[^/]+\.toml$/;

// Runs on the server and enterprise repos write to the same issues and don't
// wait for each other. After writing, the tracker waits this long, re-reads the
// comment and repairs it if another run wrote in between.
const DEFAULT_SETTLE_MS = 10_000;
const MAX_WRITE_ROUNDS = 3;

// A stack of PRs lands as several commits in one push. A push longer than this
// is not a set of PR merges (a branch merge, say), so only its head is checked.
const MAX_PUSH_COMMITS = 50;

const CLOSING_ISSUES_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 100) {
        nodes { number repository { nameWithOwner } }
      }
    }
  }
}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const repoKey = ({ owner, repo }) => `${owner}/${repo}`.toLowerCase();

function isRateLimited(error) {
  if (error.status === 429) {
    return true;
  }
  const headers = error.response?.headers || {};
  return error.status === 403 &&
    (/rate limit/i.test(error.message) || headers['x-ratelimit-remaining'] === '0' || headers['retry-after'] !== undefined);
}

async function readFile(github, home, path, ref) {
  // The raw format also works for files over 1 MB, where the JSON format has no content.
  const { data } = await github.rest.repos.getContent({ ...home, path, ref, mediaType: { format: 'raw' } });
  return String(data);
}

async function installedRepoKeys(github) {
  const repos = await github.paginate(github.rest.apps.listReposAccessibleToInstallation, { per_page: 100 });
  return new Set(repos.map((r) => r.full_name.toLowerCase()));
}

/** The head commit of the previous push to the branch, from the triggering workflow's previous run. */
async function previousPushSha(actionsGithub, home, workflowRun) {
  const { data } = await actionsGithub.rest.actions.listWorkflowRuns({
    ...home,
    workflow_id: workflowRun.workflow_id,
    branch: workflowRun.head_branch,
    event: 'push',
    per_page: 20,
  });
  const previous = data.workflow_runs
    .filter((r) => r.run_number < workflowRun.run_number)
    .sort((a, b) => b.run_number - a.run_number)[0];
  return previous?.head_sha ?? null;
}

/**
 * Returns the commits of the push that started the triggering workflow, oldest
 * first. The event names only the head commit, so the push is measured from the
 * head of the previous push. When that fails, only the head is checked.
 */
async function pushedCommits(github, actionsGithub, core, home, workflowRun) {
  const head = workflowRun.head_sha;
  let previous;
  try {
    previous = await previousPushSha(actionsGithub, home, workflowRun);
  } catch (error) {
    core.warning(`Could not list earlier runs of the triggering workflow (${error.message}); checking only ${head}. ` +
      'Does the caller grant "actions: read"?');
    return [head];
  }
  if (!previous || previous === head) {
    return [head];
  }

  const { data } = await github.rest.repos.compareCommitsWithBasehead({ ...home, basehead: `${previous}...${head}`, per_page: 100 });
  if (data.status !== 'ahead' || data.total_commits > MAX_PUSH_COMMITS) {
    core.warning(`The push ${previous}...${head} is ${data.status} with ${data.total_commits} commits, ` +
      `not a set of PR merges; checking only ${head}.`);
    return [head];
  }
  return data.commits.map((c) => c.sha);
}

/**
 * Returns the PR merged as exactly `sha`, or null. A stacked PR's base is the
 * PR below it, not the pushed branch, so the base is not checked. The commit's
 * associated PRs also include open PRs whose branch contains it.
 */
async function prMergedAs(github, home, sha) {
  const prs = await github.paginate(github.rest.repos.listPullRequestsAssociatedWithCommit,
    { ...home, commit_sha: sha, per_page: 100 });
  return prs.find((pr) => pr.merged_at && pr.merge_commit_sha === sha) || null;
}

async function branchExists(github, home, branch) {
  try {
    await github.rest.repos.getBranch({ ...home, branch });
    return true;
  } catch (error) {
    if (error.status === 404) {
      return false;
    }
    throw error;
  }
}

/**
 * Returns the release `pr` delivers to, or null with a warning. When a version
 * branch is cut, master keeps the old X.Y.Z-SNAPSHOT for a while; a master merge
 * in that window ships in the next minor, so it is skipped rather than mislabelled.
 */
async function releaseOf(github, core, home, pr, { pushedBranch, defaultBranch }) {
  const version = parseProjectVersion(await readFile(github, home, 'pom.xml', pr.merge_commit_sha));
  const release = releaseFromVersion(version);
  const prRef = formatRef({ ...home, number: pr.number });
  if (!release) {
    core.warning(`pom.xml at ${pr.merge_commit_sha} has version "${version}", not X.Y.Z-SNAPSHOT, ` +
      `so the release ${prRef} delivers to is unknown. No comments written for it.`);
    return null;
  }
  const minorBranch = release.split('.').slice(0, 2).join('.');
  if (pushedBranch === defaultBranch && await branchExists(github, home, minorBranch)) {
    core.warning(`${defaultBranch} still says ${version}, but branch ${minorBranch} exists, so ${prRef} ships in a ` +
      'later release than the pom says. No comments written for it.');
    return null;
  }
  return release;
}

async function changelogIssueRefs(github, home, pullNumber, mergeSha) {
  const files = await github.paginate(github.rest.pulls.listFiles, { ...home, pull_number: pullNumber, per_page: 100 });
  const entries = files.filter((f) => f.status === 'added' && CHANGELOG_ENTRY_RE.test(f.filename));

  const refs = [];
  for (const entry of entries) {
    refs.push(...parseChangelogIssues(await readFile(github, home, entry.filename, mergeSha)));
  }
  return refs;
}

/**
 * GraphQL fails the whole query if one closing ref is in a repo the token can't
 * see, but still returns the rest, so partial data is used. With no data at all
 * (a rate limit or an outage), the run must fail: these are the issues the merge
 * closes, which the guard reopens if they get no comment.
 */
async function closingIssueRefs(github, core, home, pullNumber, runFailures) {
  let result;
  try {
    result = await github.graphql(CLOSING_ISSUES_QUERY, { ...home, number: pullNumber });
  } catch (error) {
    if (!error.data) {
      runFailures.push(`Could not read the closing references of #${pullNumber}: ${error.message}`);
      return [];
    }
    core.warning(`Could not read all closing references of #${pullNumber}: ${error.message}`);
    result = error.data;
  }
  const nodes = result?.repository?.pullRequest?.closingIssuesReferences?.nodes || [];
  return nodes.filter((n) => n?.repository).map((n) => `${n.repository.nameWithOwner}#${n.number}`);
}

async function issueRefsOf(github, core, home, pullNumber, mergeSha, runFailures) {
  return [
    ...await changelogIssueRefs(github, home, pullNumber, mergeSha),
    ...await closingIssueRefs(github, core, home, pullNumber, runFailures),
  ];
}

function resolveAll(rawRefs, home) {
  const issues = new Map();
  const unresolved = [];
  for (const raw of rawRefs) {
    const issue = resolveIssueRef(raw, home);
    if (!issue) {
      unresolved.push(String(raw));
      continue;
    }
    if (!issues.has(repoKey(issue) + issue.number)) {
      issues.set(repoKey(issue) + issue.number, issue);
    }
  }
  return { issues: [...issues.values()], unresolved };
}

/**
 * Returns the merged default-branch PRs that `pr` backports. Only a push to a
 * branch other than the default branch can carry a backport, and each source
 * must really have been merged into the default branch, since anyone can write
 * the PR body.
 */
async function backportSources(github, core, home, pr, { pushedBranch, defaultBranch }) {
  if (pushedBranch === defaultBranch) {
    return [];
  }
  const sources = [];
  for (const number of parseBackportSources(pr.body, home)) {
    let source;
    try {
      ({ data: source } = await github.rest.pulls.get({ ...home, pull_number: number }));
    } catch (error) {
      if (error.status !== 404) {
        throw error;
      }
      core.warning(`#${pr.number} says it backports #${number}, but #${number} is not a PR; ignoring it.`);
      continue;
    }
    if (!source.merged_at || source.base.ref !== defaultBranch) {
      core.warning(`#${pr.number} says it backports #${number}, but #${number} was not merged into ${defaultBranch}; ignoring it.`);
      continue;
    }
    sources.push(source);
  }
  return sources;
}

/**
 * Backports copy the changelog entry and are not linked to the issue, since
 * closing keywords only work on the default branch. If none of a backport's
 * own refs resolve, its original PRs' issues are used.
 */
async function collectIssues(github, core, home, pr, branches, runFailures) {
  const own = resolveAll(await issueRefsOf(github, core, home, pr.number, pr.merge_commit_sha, runFailures), home);
  if (own.issues.length > 0) {
    return own;
  }
  const sources = await backportSources(github, core, home, pr, branches);
  if (sources.length === 0) {
    return own;
  }
  core.info(`#${pr.number} names no issues; using those of ${sources.map((s) => `#${s.number}`).join(', ')}, which it backports.`);
  const refs = [];
  for (const source of sources) {
    refs.push(...await issueRefsOf(github, core, home, source.number, source.merge_commit_sha, runFailures));
  }
  const fromSources = resolveAll(refs, home);
  return { issues: fromSources.issues, unresolved: [...own.unresolved, ...fromSources.unresolved] };
}

async function listTrackerComments(github, issue, botLogin) {
  const { owner, repo, number: issue_number } = issue;
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number, per_page: 100 });
  return comments
    .filter((c) => c.user?.login === botLogin && (c.body || '').startsWith(TRACKER_MARKER))
    .sort((a, b) => a.id - b.id);
}

function mergeComments(comments, additions) {
  let deliveries = [];
  for (const comment of comments) {
    for (const d of parseTrackerComment(comment.body)) {
      for (const pr of d.prs) {
        deliveries = addDelivery(deliveries, d.release, pr);
      }
    }
  }
  for (const { release, prRef } of additions) {
    deliveries = addDelivery(deliveries, release, prRef);
  }
  return deliveries;
}

/** Runs a write that another run may have made moot; returns false if the comment was already gone. */
async function writeUnlessGone(write) {
  try {
    await write();
    return true;
  } catch (error) {
    if (error.status === 404) {
      return false;
    }
    throw error;
  }
}

/**
 * Brings one issue's tracker comments to a single comment listing every release
 * they list plus this run's. Returns 'settled' if nothing needed writing, else
 * 'written', so the caller checks again after other runs had time to write.
 */
async function syncIssue({ github, core, target, botLogin, dryRun, canWrite }) {
  const { issue, additions } = target;
  const { owner, repo } = issue;
  const trackerComments = await listTrackerComments(github, issue, botLogin);
  const body = renderTrackerComment(mergeComments(trackerComments, additions));
  const [primary, ...duplicates] = trackerComments;

  if (primary && primary.body === body && duplicates.length === 0) {
    target.result ??= 'unchanged';
    return 'settled';
  }

  const action = primary ? 'update' : 'create';
  if (dryRun) {
    const lines = additions.map((a) => `"${a.release}: ${a.prRef}"`).join(', ');
    core.info(`Would ${action} the tracker comment on ${formatRef(issue)}, adding ${lines}.`);
    target.result = `would ${action}`;
    return 'settled';
  }
  if (!canWrite) {
    throw new Error(`the tracker comment was still changing after ${MAX_WRITE_ROUNDS} writes`);
  }

  if (primary) {
    // If another run deleted it as a duplicate, the next round re-reads and writes again.
    await writeUnlessGone(() => github.rest.issues.updateComment({ owner, repo, comment_id: primary.id, body }));
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: issue.number, body });
  }
  for (const duplicate of duplicates) {
    await writeUnlessGone(() => github.rest.issues.deleteComment({ owner, repo, comment_id: duplicate.id }));
  }
  target.result ??= `${action}d`;
  return 'written';
}

/** Repos without the App are filtered out before any call, so every error here is real. */
function recordFailure(core, target, error) {
  const issueRef = formatRef(target.issue);
  const skipReasons = { 404: 'issue not found', 410: 'issue deleted, or issues turned off' };
  const skipReason = !isRateLimited(error) && skipReasons[error.status];
  if (skipReason) {
    core.warning(`Skipped ${issueRef}: ${skipReason} (HTTP ${error.status}).`);
    target.result = 'skipped';
    target.detail = `${skipReason} (HTTP ${error.status})`;
  } else {
    core.warning(`Failed to write ${issueRef}: ${error.message}`);
    target.result = 'failed';
    target.detail = error.message;
  }
}

async function trackIssues({ github, core, targets, botLogin, dryRun, settleMs }) {
  let pending = targets;
  for (let round = 0; pending.length > 0; round++) {
    if (round > 0) {
      await sleep(settleMs);
    }
    const stillWriting = [];
    for (const target of pending) {
      try {
        const canWrite = round < MAX_WRITE_ROUNDS;
        if (await syncIssue({ github, core, target, botLogin, dryRun, canWrite }) === 'written') {
          stillWriting.push(target);
        }
      } catch (error) {
        recordFailure(core, target, error);
      }
    }
    pending = stillWriting;
  }
  return targets.map((t) => ({ issue: formatRef(t.issue), result: t.result, detail: t.detail }));
}

async function writeSummary(core, { deliveredPrs, dryRun, results }) {
  const prs = deliveredPrs.map((d) => `${d.prRef} (${d.release})`).join(', ');
  await core.summary
    .addHeading(`Release tracker${dryRun ? ' (dry run)' : ''}`, 2)
    .addRaw(`<p>Merged PRs: ${escapeHtml(prs)}.</p>`, true)
    .addTable([
      [{ data: 'Issue', header: true }, { data: 'Result', header: true }, { data: 'Detail', header: true }],
      ...results.map((r) => [r.issue, r.result, r.detail || ''].map(escapeHtml)),
    ])
    .write();
}

/**
 * Runs for a `workflow_run` event whose triggering workflow ran for a push to
 * master or a version branch. Posts or updates one "Delivered in release"
 * comment on each issue named by the PRs merged in that push. Never throws for
 * a single issue; reports failures through `core.setFailed` after trying them all.
 * @param {object} options.github client with the App token, used for everything but workflow runs
 * @param {object} [options.actionsGithub] client that can list the repo's workflow runs; defaults to `github`
 * @param {number} [options.settleMs] how long to wait before checking a written comment again
 * @returns {Promise<Array<{issue: string, result: string, detail?: string}>>}
 */
async function run({ github, actionsGithub = github, context, core, botLogin, dryRun, settleMs = DEFAULT_SETTLE_MS }) {
  const workflowRun = context.payload.workflow_run;
  if (workflowRun?.event !== 'push') {
    core.info(`The triggering workflow ran for "${workflowRun?.event}", not a push; nothing to track.`);
    return [];
  }
  if (!botLogin) {
    core.setFailed('The bot-login input is empty, so the tracker cannot find its own comments.');
    return [];
  }

  const home = { owner: context.repo.owner, repo: context.repo.repo };
  const branches = { pushedBranch: workflowRun.head_branch, defaultBranch: context.payload.repository.default_branch };

  const prs = [];
  for (const sha of await pushedCommits(github, actionsGithub, core, home, workflowRun)) {
    const pr = await prMergedAs(github, home, sha);
    if (pr) {
      prs.push(pr);
    }
  }
  if (prs.length === 0) {
    core.info(`No PR was merged in the push to ${branches.pushedBranch} ending at ${workflowRun.head_sha}; nothing to track.`);
    return [];
  }

  const runFailures = [];
  const results = [];
  const deliveredPrs = [];
  const targets = new Map();
  for (const pr of prs) {
    const release = await releaseOf(github, core, home, pr, branches);
    if (!release) {
      continue;
    }
    const prRef = formatRef({ ...home, number: pr.number });
    deliveredPrs.push({ prRef, release });
    const { issues, unresolved } = await collectIssues(github, core, home, pr, branches, runFailures);
    for (const ref of unresolved) {
      core.warning(`Skipped issue ref "${ref}" in ${prRef}: it is not a number, a repo#N or an owner/repo#N ref.`);
      results.push({ issue: ref, result: 'skipped', detail: 'cannot resolve ref' });
    }
    for (const issue of issues) {
      const key = repoKey(issue) + issue.number;
      if (!targets.has(key)) {
        targets.set(key, { issue, additions: [] });
      }
      targets.get(key).additions.push({ release, prRef });
    }
  }

  if (targets.size === 0 && results.length === 0) {
    if (deliveredPrs.length > 0 && runFailures.length === 0) {
      core.info(`${deliveredPrs.map((d) => d.prRef).join(', ')} name no issues in changelog entries or closing references; nothing to track.`);
    }
    for (const failure of runFailures) {
      core.setFailed(failure);
    }
    return [];
  }

  const installed = await installedRepoKeys(github);
  const reachable = [];
  for (const target of targets.values()) {
    if (installed.has(repoKey(target.issue))) {
      reachable.push(target);
    } else {
      core.warning(`Skipped ${formatRef(target.issue)}: the App is not installed on ${target.issue.owner}/${target.issue.repo}.`);
      results.push({ issue: formatRef(target.issue), result: 'skipped', detail: 'App not installed on repo' });
    }
  }
  results.push(...await trackIssues({ github, core, targets: reachable, botLogin, dryRun, settleMs }));

  await writeSummary(core, { deliveredPrs, dryRun, results });

  const failed = results.filter((r) => r.result === 'failed');
  if (failed.length > 0) {
    runFailures.push(`Could not write the tracker comment on ${failed.map((r) => r.issue).join(', ')}.`);
  }
  for (const failure of runFailures) {
    core.setFailed(failure);
  }
  return results;
}

module.exports = { run };
