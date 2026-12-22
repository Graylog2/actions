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
} = require('./lib');

const CHANGELOG_ENTRY_RE = /^changelog\/unreleased\/[^/]+\.toml$/;

// The App gets these when it is not installed on, or has no access to, the issue's repo.
const NO_ACCESS_STATUSES = new Set([403, 404]);

const CLOSING_ISSUES_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 100) {
        nodes { number repository { nameWithOwner } }
      }
    }
  }
}`;

async function readFile(github, { owner, repo }, path, ref) {
  const { data } = await github.rest.repos.getContent({ owner, repo, path, ref });
  return Buffer.from(data.content, data.encoding || 'base64').toString('utf-8');
}

async function readRelease(github, home, mergeSha) {
  const version = parseProjectVersion(await readFile(github, home, 'pom.xml', mergeSha));
  return { version, release: releaseFromVersion(version) };
}

async function changelogIssueRefs(github, home, pullNumber, mergeSha) {
  const files = await github.paginate(github.rest.pulls.listFiles,
    { owner: home.owner, repo: home.repo, pull_number: pullNumber, per_page: 100 });
  const entries = files.filter((f) => f.status === 'added' && CHANGELOG_ENTRY_RE.test(f.filename));

  const refs = [];
  for (const entry of entries) {
    refs.push(...parseChangelogIssues(await readFile(github, home, entry.filename, mergeSha)));
  }
  return refs;
}

async function closingIssueRefs(github, home, pullNumber) {
  const result = await github.graphql(CLOSING_ISSUES_QUERY, { owner: home.owner, repo: home.repo, number: pullNumber });
  return result.repository.pullRequest.closingIssuesReferences.nodes
    .map((n) => `${n.repository.nameWithOwner}#${n.number}`);
}

async function issueRefsOf(github, home, pullNumber, mergeSha) {
  return [
    ...await changelogIssueRefs(github, home, pullNumber, mergeSha),
    ...await closingIssueRefs(github, home, pullNumber),
  ];
}

/**
 * Backports copy the changelog entry and are not linked to the issue, since
 * closing keywords only work on the default branch. If a backport names no
 * issues itself, its original PR's issues are used.
 */
async function collectIssueRefs(github, core, home, pr) {
  const own = await issueRefsOf(github, home, pr.number, pr.merge_commit_sha);
  if (own.length > 0) {
    return own;
  }
  const sourceNumber = parseBackportSource(pr.body);
  if (!sourceNumber) {
    return [];
  }
  core.info(`PR names no issues; using those of #${sourceNumber}, which it backports.`);
  const { data: source } = await github.rest.pulls.get({ owner: home.owner, repo: home.repo, pull_number: sourceNumber });
  return issueRefsOf(github, home, sourceNumber, source.merge_commit_sha);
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

async function trackIssue({ github, core, issue, release, prRef, botLogin, dryRun }) {
  const { owner, repo, number: issue_number } = issue;
  const comments = await github.paginate(github.rest.issues.listComments,
    { owner, repo, issue_number, per_page: 100 });
  const existing = comments.find((c) => c.user?.login === botLogin && (c.body || '').startsWith(TRACKER_MARKER));

  const body = renderTrackerComment(addDelivery(parseTrackerComment(existing?.body), release, prRef));
  if (existing && existing.body === body) {
    return { result: 'unchanged' };
  }

  const action = existing ? 'update' : 'create';
  if (dryRun) {
    core.info(`Would ${action} the tracker comment on ${formatRef(issue)}:\n${body}`);
    return { result: `would ${action}` };
  }
  if (existing) {
    await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number, body });
  }
  return { result: `${action}d` };
}

async function writeSummary(core, { release, prRef, dryRun, results }) {
  await core.summary
    .addHeading(`Release tracker${dryRun ? ' (dry run)' : ''}`, 2)
    .addRaw(`<p>${prRef} delivers to release ${release}.</p>`, true)
    .addTable([
      [{ data: 'Issue', header: true }, { data: 'Result', header: true }, { data: 'Detail', header: true }],
      ...results.map((r) => [r.issue, r.result, r.detail || '']),
    ])
    .write();
}

/**
 * Posts or updates one "Delivered in release" comment on each issue the merged
 * PR in `context` names. Never throws for a single issue; reports failures
 * through `core.setFailed` after every issue has been tried.
 * @returns {Promise<Array<{issue: string, result: string, detail?: string}>>}
 */
async function run({ github, context, core, botLogin, dryRun }) {
  const pr = context.payload.pull_request;
  if (!pr?.merged) {
    core.info('The PR was closed without merging; nothing to track.');
    return [];
  }
  if (!botLogin) {
    core.setFailed('The bot-login input is empty, so the tracker cannot find its own comments.');
    return [];
  }

  const home = { owner: pr.base.repo.owner.login, repo: pr.base.repo.name };
  const prRef = formatRef({ ...home, number: pr.number });

  const { version, release } = await readRelease(github, home, pr.merge_commit_sha);
  if (!release) {
    core.warning(`pom.xml at ${pr.merge_commit_sha} has version "${version}", not X.Y.Z-SNAPSHOT, ` +
      `so the release ${prRef} delivers to is unknown. No comments written.`);
    return [];
  }

  const { issues, unresolved } = resolveAll(await collectIssueRefs(github, core, home, pr), home);
  if (issues.length === 0 && unresolved.length === 0) {
    core.info(`${prRef} names no issues in its changelog entries or closing references; nothing to track.`);
    return [];
  }

  const results = unresolved.map((ref) => {
    core.warning(`Skipped issue ref "${ref}": it is not a number or an owner/repo#N ref.`);
    return { issue: ref, result: 'skipped', detail: 'cannot resolve ref' };
  });

  for (const issue of issues) {
    const issueRef = formatRef(issue);
    try {
      const outcome = await trackIssue({ github, core, issue, release, prRef, botLogin, dryRun });
      results.push({ issue: issueRef, ...outcome });
    } catch (error) {
      if (NO_ACCESS_STATUSES.has(error.status)) {
        core.warning(`Skipped ${issueRef}: the App cannot reach it (HTTP ${error.status}). Is it installed on ${issue.owner}/${issue.repo}?`);
        results.push({ issue: issueRef, result: 'skipped', detail: `no access (HTTP ${error.status})` });
      } else {
        core.warning(`Failed to write ${issueRef}: ${error.message}`);
        results.push({ issue: issueRef, result: 'failed', detail: error.message });
      }
    }
  }

  await writeSummary(core, { release, prRef, dryRun, results });

  const failed = results.filter((r) => r.result === 'failed');
  if (failed.length > 0) {
    core.setFailed(`Could not write the tracker comment on ${failed.map((r) => r.issue).join(', ')}.`);
  }
  return results;
}

module.exports = { run };
