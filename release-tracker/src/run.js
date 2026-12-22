const {
  TRACKER_MARKER,
  parseProjectVersion,
  releaseFromVersion,
  parseChangelogIssues,
  resolveIssueRef,
  formatRef,
  parseBackportSource,
  parseTrackerComment,
  addDelivery,
  renderTrackerComment,
  escapeHtml,
} = require('./lib');

const CHANGELOG_ENTRY_RE = /^changelog\/unreleased\/[^/]+\.toml$/;

// The App gets these when it is not installed on the issue's repo, or the issue
// is gone or has issues turned off. GitHub also uses 403 for rate limits, which
// isRateLimited picks out first.
const NO_ACCESS_STATUSES = new Set([403, 404, 410]);

// Runs on the server and enterprise repos write to the same issues and don't
// wait for each other. After writing, the tracker waits this long, re-reads the
// comment and repairs it if another run wrote in between.
const DEFAULT_SETTLE_MS = 10_000;
const MAX_WRITE_ROUNDS = 3;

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

/**
 * Returns the PR whose merge made the push that started the triggering
 * workflow, or null. The commit's associated PRs can include open PRs whose
 * branch contains it, so only the PR merged as exactly this commit counts.
 */
async function findMergedPr(github, home, workflowRun) {
  const prs = await github.paginate(github.rest.repos.listPullRequestsAssociatedWithCommit,
    { ...home, commit_sha: workflowRun.head_sha, per_page: 100 });
  return prs.find((pr) => pr.merged_at &&
    pr.merge_commit_sha === workflowRun.head_sha &&
    pr.base.ref === workflowRun.head_branch) || null;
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

/** GraphQL fails the whole query if one closing ref is in a repo the token can't see, so use what it did return. */
async function closingIssueRefs(github, core, home, pullNumber) {
  let result;
  try {
    result = await github.graphql(CLOSING_ISSUES_QUERY, { ...home, number: pullNumber });
  } catch (error) {
    core.warning(`Could not read all closing references of #${pullNumber}: ${error.message}`);
    result = error.data;
  }
  const nodes = result?.repository?.pullRequest?.closingIssuesReferences?.nodes || [];
  return nodes.filter((n) => n?.repository).map((n) => `${n.repository.nameWithOwner}#${n.number}`);
}

async function issueRefsOf(github, core, home, pullNumber, mergeSha) {
  return [
    ...await changelogIssueRefs(github, home, pullNumber, mergeSha),
    ...await closingIssueRefs(github, core, home, pullNumber),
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
    const key = formatRef(issue).toLowerCase();
    if (!issues.has(key)) {
      issues.set(key, issue);
    }
  }
  return { issues: [...issues.values()], unresolved };
}

/**
 * Returns the merged default-branch PR that `pr` backports, or null. Only a PR
 * into another branch can be a backport, and the source must really have been
 * merged into the default branch, since anyone can write the PR body.
 */
async function findBackportSource(github, core, home, pr, defaultBranch) {
  if (pr.base.ref === defaultBranch) {
    return null;
  }
  const sourceNumber = parseBackportSource(pr.body, home);
  if (!sourceNumber) {
    return null;
  }
  const { data: source } = await github.rest.pulls.get({ ...home, pull_number: sourceNumber });
  if (!source.merged_at || source.base.ref !== defaultBranch) {
    core.warning(`#${pr.number} says it backports #${sourceNumber}, but #${sourceNumber} was not merged into ${defaultBranch}; ignoring it.`);
    return null;
  }
  return source;
}

/**
 * Backports copy the changelog entry and are not linked to the issue, since
 * closing keywords only work on the default branch. If none of a backport's
 * own refs resolve, its original PR's issues are used.
 */
async function collectIssues(github, core, home, pr, defaultBranch) {
  const own = resolveAll(await issueRefsOf(github, core, home, pr.number, pr.merge_commit_sha), home);
  if (own.issues.length > 0) {
    return own;
  }
  const source = await findBackportSource(github, core, home, pr, defaultBranch);
  if (!source) {
    return own;
  }
  core.info(`#${pr.number} names no issues; using those of #${source.number}, which it backports.`);
  const fromSource = resolveAll(await issueRefsOf(github, core, home, source.number, source.merge_commit_sha), home);
  return { issues: fromSource.issues, unresolved: [...own.unresolved, ...fromSource.unresolved] };
}

async function listTrackerComments(github, issue, botLogin) {
  const { owner, repo, number: issue_number } = issue;
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number, per_page: 100 });
  return comments
    .filter((c) => c.user?.login === botLogin && (c.body || '').startsWith(TRACKER_MARKER))
    .sort((a, b) => a.id - b.id);
}

/**
 * Brings one issue's tracker comments to a single comment listing every release
 * they list plus this one. Returns 'settled' if nothing needed writing, else
 * 'written', so the caller checks again after other runs had time to write.
 */
async function syncIssue({ github, core, target, release, prRef, botLogin, dryRun, canWrite }) {
  const { issue } = target;
  const { owner, repo } = issue;
  const trackerComments = await listTrackerComments(github, issue, botLogin);
  const known = trackerComments.reduce((acc, c) => {
    let merged = acc;
    for (const d of parseTrackerComment(c.body)) {
      for (const pr of d.prs) {
        merged = addDelivery(merged, d.release, pr);
      }
    }
    return merged;
  }, []);
  const body = renderTrackerComment(addDelivery(known, release, prRef));
  const [primary, ...duplicates] = trackerComments;

  if (primary && primary.body === body && duplicates.length === 0) {
    target.result ??= 'unchanged';
    return 'settled';
  }

  const action = primary ? 'update' : 'create';
  if (dryRun) {
    core.info(`Would ${action} the tracker comment on ${formatRef(issue)}, adding "${release}: ${prRef}".`);
    target.result = `would ${action}`;
    return 'settled';
  }
  if (!canWrite) {
    throw new Error(`the tracker comment was still changing after ${MAX_WRITE_ROUNDS} writes`);
  }

  if (primary) {
    await github.rest.issues.updateComment({ owner, repo, comment_id: primary.id, body });
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: issue.number, body });
  }
  for (const duplicate of duplicates) {
    await github.rest.issues.deleteComment({ owner, repo, comment_id: duplicate.id });
  }
  target.result ??= `${action}d`;
  return 'written';
}

function recordFailure(core, target, error) {
  const issueRef = formatRef(target.issue);
  if (!isRateLimited(error) && NO_ACCESS_STATUSES.has(error.status)) {
    core.warning(`Skipped ${issueRef}: the App cannot reach it (HTTP ${error.status}). Is it installed on ${target.issue.owner}/${target.issue.repo}?`);
    target.result = 'skipped';
    target.detail = `no access (HTTP ${error.status})`;
  } else {
    core.warning(`Failed to write ${issueRef}: ${error.message}`);
    target.result = 'failed';
    target.detail = error.message;
  }
}

async function trackIssues({ github, core, issues, release, prRef, botLogin, dryRun, settleMs }) {
  const targets = issues.map((issue) => ({ issue }));
  let pending = targets;
  for (let round = 0; pending.length > 0; round++) {
    if (round > 0) {
      await sleep(settleMs);
    }
    const stillWriting = [];
    for (const target of pending) {
      try {
        const canWrite = round < MAX_WRITE_ROUNDS;
        if (await syncIssue({ github, core, target, release, prRef, botLogin, dryRun, canWrite }) === 'written') {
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

async function writeSummary(core, { release, prRef, dryRun, results }) {
  await core.summary
    .addHeading(`Release tracker${dryRun ? ' (dry run)' : ''}`, 2)
    .addRaw(`<p>${escapeHtml(prRef)} delivers to release ${escapeHtml(release)}.</p>`, true)
    .addTable([
      [{ data: 'Issue', header: true }, { data: 'Result', header: true }, { data: 'Detail', header: true }],
      ...results.map((r) => [r.issue, r.result, r.detail || ''].map(escapeHtml)),
    ])
    .write();
}

/**
 * Runs for a `workflow_run` event whose triggering workflow ran for a push to
 * master or a version branch. Posts or updates one "Delivered in release"
 * comment on each issue named by the PR that made the push. Never throws for a
 * single issue; reports failures through `core.setFailed` after trying them all.
 * @param {number} [options.settleMs] how long to wait before checking a written comment again
 * @returns {Promise<Array<{issue: string, result: string, detail?: string}>>}
 */
async function run({ github, context, core, botLogin, dryRun, settleMs = DEFAULT_SETTLE_MS }) {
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
  const defaultBranch = context.payload.repository.default_branch;

  const pr = await findMergedPr(github, home, workflowRun);
  if (!pr) {
    core.info(`No merged PR into ${workflowRun.head_branch} made commit ${workflowRun.head_sha}; nothing to track.`);
    return [];
  }
  const prRef = formatRef({ ...home, number: pr.number });

  const version = parseProjectVersion(await readFile(github, home, 'pom.xml', pr.merge_commit_sha));
  const release = releaseFromVersion(version);
  if (!release) {
    core.warning(`pom.xml at ${pr.merge_commit_sha} has version "${version}", not X.Y.Z-SNAPSHOT, ` +
      `so the release ${prRef} delivers to is unknown. No comments written.`);
    return [];
  }

  const { issues, unresolved } = await collectIssues(github, core, home, pr, defaultBranch);
  if (issues.length === 0 && unresolved.length === 0) {
    core.info(`${prRef} names no issues in its changelog entries or closing references; nothing to track.`);
    return [];
  }

  const results = unresolved.map((ref) => {
    core.warning(`Skipped issue ref "${ref}": it is not a number, a repo#N or an owner/repo#N ref.`);
    return { issue: ref, result: 'skipped', detail: 'cannot resolve ref' };
  });
  results.push(...await trackIssues({ github, core, issues, release, prRef, botLogin, dryRun, settleMs }));

  await writeSummary(core, { release, prRef, dryRun, results });

  const failed = results.filter((r) => r.result === 'failed');
  if (failed.length > 0) {
    core.setFailed(`Could not write the tracker comment on ${failed.map((r) => r.issue).join(', ')}.`);
  }
  return results;
}

module.exports = { run };
