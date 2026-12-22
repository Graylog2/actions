const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { run } = require('../src/run');
const { TRACKER_MARKER } = require('../src/lib');
const { FakeGitHub, FakeCore } = require('./fake-github');

const BOT = 'graylog-issue-guard[bot]';
const OWNER = 'Graylog2';
const SERVER = 'graylog2-server';
const ENTERPRISE = 'graylog-plugin-enterprise';
const MERGE_SHA = 'merge-sha-1';
const MERGED_AT = '2026-12-22T10:00:00Z';
const TRIGGER_WORKFLOW_ID = 77;
const RUN_NUMBER = 42;

const snapshotPom = (version) => `<project><artifactId>graylog-parent</artifactId><version>${version}</version></project>`;
const added = (filename) => ({ filename, status: 'added' });
const trackerComment = (...lines) => [TRACKER_MARKER, 'Delivered in release: x', '', ...lines].join('\n');

function pushContext({ repo = SERVER, branch = 'master', sha = MERGE_SHA, event = 'push' } = {}) {
  return {
    repo: { owner: OWNER, repo },
    payload: {
      workflow_run: { id: 9000, run_number: RUN_NUMBER, workflow_id: TRIGGER_WORKFLOW_ID, event, head_sha: sha, head_branch: branch },
      repository: { default_branch: 'master' },
    },
  };
}

/** A repo where PR `number` was merged into `branch` as MERGE_SHA. */
function setup({ version = '7.3.0-SNAPSHOT', repo = SERVER, number = 500, branch = 'master', body = '', files = [], closing = [], changelogs = {} } = {}) {
  const github = new FakeGitHub(BOT);
  const core = new FakeCore();
  github.setFile(OWNER, repo, MERGE_SHA, 'pom.xml', snapshotPom(version));
  github.addPull(OWNER, repo, number, {
    data: { body, merged_at: MERGED_AT, merge_commit_sha: MERGE_SHA, base: { ref: branch } },
    files,
    closing,
  });
  for (const [path, text] of Object.entries(changelogs)) {
    github.setFile(OWNER, repo, MERGE_SHA, path, text);
  }
  return { github, core, context: pushContext({ repo, branch }) };
}

/** Adds PR `number`, merged into master as `sha`, for a backport to point at. */
function addOriginal(github, number, { sha = 'original-sha', files = [], closing = [], branch = 'master', merged = true } = {}) {
  github.addPull(OWNER, SERVER, number, {
    data: { merged_at: merged ? MERGED_AT : null, merge_commit_sha: sha, base: { ref: branch } },
    files,
    closing,
  });
}

const runTracker = (env, options = {}) => run({ botLogin: BOT, dryRun: false, settleMs: 0, ...env, ...options });
const writtenIssues = (github) => github.writes.filter((w) => w.type !== 'delete').map((w) => w.issue).sort();
const commentBodies = (github, repo, number) => github.commentsOn(OWNER, repo, number).map((c) => c.body);

describe('run: finding the merged PR', () => {
  it('comments on the issues from added changelog entries and closing refs, once each', async () => {
    const env = setup({
      files: [added('changelog/unreleased/pr-500.toml')],
      changelogs: { 'changelog/unreleased/pr-500.toml': `type = "f"\nissues = ["11", "Graylog2/graylog-plugin-enterprise#22"]` },
      closing: ['Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#33'],
    });

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github),
      ['Graylog2/graylog-plugin-enterprise#22', 'Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#33']);
    assert.deepEqual(commentBodies(env.github, SERVER, 11),
      [`${TRACKER_MARKER}\nDelivered in release: 7.3.0\n\n- 7.3.0: Graylog2/graylog2-server#500`]);
    assert.deepEqual(env.core.failures, []);
  });

  it('does nothing for a push that no merged PR made', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    env.context = pushContext({ sha: 'direct-push-sha' });
    env.github.addPull(OWNER, SERVER, 600, { data: { body: '' }, commits: ['direct-push-sha'] });

    await runTracker(env);

    assert.deepEqual(env.github.writes, []);
    assert.match(env.core.infos.join('\n'), /no PR was merged/i);
  });

  it('tracks every PR of a stack that landed in one push, whatever its base branch', async () => {
    const env = setup({ number: 503, branch: 'stack-b', closing: ['Graylog2/graylog2-server#33'] });
    env.context = pushContext({ branch: 'master' });
    for (const [number, sha, base, issue] of [[501, 'stack-1', 'master', '11'], [502, 'stack-2', 'stack-a', '22']]) {
      env.github.addPull(OWNER, SERVER, number, {
        data: { merged_at: MERGED_AT, merge_commit_sha: sha, base: { ref: base } },
        files: [added(`changelog/unreleased/pr-${number}.toml`)],
      });
      env.github.setFile(OWNER, SERVER, sha, `changelog/unreleased/pr-${number}.toml`, `issues = ["${issue}"]`);
      env.github.setFile(OWNER, SERVER, sha, 'pom.xml', snapshotPom('7.3.0-SNAPSHOT'));
    }
    env.github.addWorkflowRun(OWNER, SERVER, { workflow_id: TRIGGER_WORKFLOW_ID, head_branch: 'master', run_number: RUN_NUMBER - 1, head_sha: 'previous-push' });
    env.github.setComparison(OWNER, SERVER, 'previous-push', MERGE_SHA, ['stack-1', 'stack-2', MERGE_SHA]);

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github),
      ['Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#22', 'Graylog2/graylog2-server#33']);
    assert.match(commentBodies(env.github, SERVER, 22)[0], /^- 7\.3\.0: Graylog2\/graylog2-server#502$/m);
  });

  it('checks only the pushed commit when the push cannot be measured', async () => {
    for (const status of ['diverged', 'too many']) {
      const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
      env.github.addPull(OWNER, SERVER, 499, { data: { merged_at: MERGED_AT, merge_commit_sha: 'older', base: { ref: 'master' } }, closing: ['Graylog2/graylog2-server#44'] });
      env.github.addWorkflowRun(OWNER, SERVER, { workflow_id: TRIGGER_WORKFLOW_ID, head_branch: 'master', run_number: RUN_NUMBER - 1, head_sha: 'previous-push' });
      const commits = status === 'too many' ? [...Array(60).keys()].map((i) => `c${i}`).concat(['older', MERGE_SHA]) : ['older', MERGE_SHA];
      env.github.setComparison(OWNER, SERVER, 'previous-push', MERGE_SHA, commits, status === 'diverged' ? 'diverged' : 'ahead');

      await runTracker(env);

      assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#33'], status);
      assert.equal(env.core.warnings.length, 1, status);
    }
  });

  it('checks only the pushed commit when the workflow runs cannot be listed', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    const actionsGithub = { rest: { actions: { listWorkflowRuns: async () => { throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 }); } } } };

    await runTracker(env, { actionsGithub });

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#33']);
    assert.match(env.core.warnings.join('\n'), /actions: read/);
  });

  it('does nothing when the triggering workflow did not run for a push', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    env.context.payload.workflow_run.event = 'pull_request';

    await runTracker(env);

    assert.deepEqual(env.github.writes, []);
  });

  it('ignores changelog files the PR modified but did not add', async () => {
    const env = setup({
      files: [{ filename: 'changelog/unreleased/pr-1.toml', status: 'modified' }],
      changelogs: { 'changelog/unreleased/pr-1.toml': 'issues = ["11"]' },
      closing: ['Graylog2/graylog2-server#33'],
    });

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#33']);
  });

  it('writes nothing and warns when the pom version is not a snapshot', async () => {
    const env = setup({ version: '7.3.0', closing: ['Graylog2/graylog2-server#33'] });

    await runTracker(env);

    assert.deepEqual(env.github.writes, []);
    assert.match(env.core.warnings.join('\n'), /7\.3\.0/);
  });

  it('writes nothing for a master merge made before master\'s version was bumped after a branch cut', async () => {
    const env = setup({ version: '7.2.0-SNAPSHOT', closing: ['Graylog2/graylog2-server#33'] });
    env.github.addBranch(OWNER, SERVER, '7.2');

    await runTracker(env);

    assert.deepEqual(env.github.writes, []);
    assert.match(env.core.warnings.join('\n'), /7\.2/);
  });

  it('reads the release from the enterprise pom, past its parent version', async () => {
    const env = setup({ repo: ENTERPRISE, closing: ['Graylog2/graylog-plugin-enterprise#9'] });
    env.github.setFile(OWNER, ENTERPRISE, MERGE_SHA, 'pom.xml',
      '<project><parent><version>9.9.9-SNAPSHOT</version></parent><version>7.2.4-SNAPSHOT</version></project>');

    await runTracker(env);

    assert.match(commentBodies(env.github, ENTERPRISE, 9)[0], /^- 7\.2\.4: Graylog2\/graylog-plugin-enterprise#500$/m);
  });

  it('logs and stops when the PR names no issues', async () => {
    const env = setup();

    await runTracker(env);

    assert.deepEqual(env.github.writes, []);
    assert.match(env.core.infos.join('\n'), /no issues/i);
    assert.deepEqual(env.core.failures, []);
  });

  it('refuses to run without a bot login, which it needs to find its own comment', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });

    await runTracker(env, { botLogin: '' });

    assert.deepEqual(env.github.writes, []);
    assert.equal(env.core.failures.length, 1);
  });
});

describe('run: backports', () => {
  const botBackportBody = 'Note: This is a backport of #500 to `7.1`.\nOriginal author: @x';

  function backport(body, ownFiles = [], ownChangelogs = {}) {
    const env = setup({ version: '7.1.14-SNAPSHOT', number: 501, branch: '7.1', body, files: ownFiles, changelogs: ownChangelogs });
    addOriginal(env.github, 500, { files: [added('changelog/unreleased/pr-500.toml')], closing: ['Graylog2/graylog2-server#33'] });
    env.github.setFile(OWNER, SERVER, 'original-sha', 'changelog/unreleased/pr-500.toml', 'issues = ["11"]');
    return env;
  }

  it('takes the issues of the original PR for a backport that names none, and lists the backport PR', async () => {
    const env = backport(botBackportBody);

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#33']);
    assert.match(commentBodies(env.github, SERVER, 33)[0], /^- 7\.1\.14: Graylog2\/graylog2-server#501$/m);
  });

  it('recognises a manual backport', async () => {
    const env = backport('Backport of Graylog2/graylog2-server#500 to the `7.1` branch.');

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#33']);
  });

  it('falls back to the original PR when the backport names only refs that cannot be resolved', async () => {
    const env = backport(botBackportBody, [added('changelog/unreleased/pr-500.toml')],
      { 'changelog/unreleased/pr-500.toml': 'issues = [""]' });

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#33']);
  });

  it('ignores backport text on a PR merged into the default branch', async () => {
    const env = setup({ number: 502, body: botBackportBody });
    addOriginal(env.github, 500, { closing: ['Graylog2/graylog2-server#33'] });

    await runTracker(env);

    assert.deepEqual(env.github.writes, []);
  });

  it('refuses a backport source that was not merged into the default branch', async () => {
    const env = setup({ version: '7.1.14-SNAPSHOT', number: 501, branch: '7.1', body: botBackportBody });
    addOriginal(env.github, 500, { branch: '7.2', closing: ['Graylog2/graylog2-server#33'] });

    await runTracker(env);

    assert.deepEqual(env.github.writes, []);
    assert.match(env.core.warnings.join('\n'), /#500/);
  });

  it('takes the issues of every PR a backport names', async () => {
    const env = backport('Note: This is a backport of #500 and #510 to `7.1`.');
    addOriginal(env.github, 510, { sha: 'original-2', closing: ['Graylog2/graylog2-server#55'] });

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github),
      ['Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#33', 'Graylog2/graylog2-server#55']);
  });

  it('warns and goes on when a backport names a number that is not a PR', async () => {
    const env = setup({ version: '7.1.14-SNAPSHOT', number: 501, branch: '7.1', body: 'Backport of #404 to 7.1' });

    const results = await runTracker(env);

    assert.deepEqual(results, []);
    assert.match(env.core.warnings.join('\n'), /#404/);
    assert.deepEqual(env.core.failures, []);
  });

  it('refuses a backport source that was never merged', async () => {
    const env = setup({ version: '7.1.14-SNAPSHOT', number: 501, branch: '7.1', body: botBackportBody });
    addOriginal(env.github, 500, { merged: false, closing: ['Graylog2/graylog2-server#33'] });

    await runTracker(env);

    assert.deepEqual(env.github.writes, []);
  });
});

describe('run: writing the comment', () => {
  it('adds a release to the existing tracker comment instead of posting a second one', async () => {
    const env = setup({ version: '7.1.14-SNAPSHOT', number: 501, branch: '7.1', closing: ['Graylog2/graylog2-server#33'] });
    env.github.addComment(OWNER, SERVER, 33, { login: BOT, body: trackerComment('- 7.3.0: Graylog2/graylog2-server#500') });

    await runTracker(env);

    assert.deepEqual(env.github.writes.map((w) => w.type), ['update']);
    assert.deepEqual(commentBodies(env.github, SERVER, 33), [[
      TRACKER_MARKER,
      'Delivered in release: 7.3.0, 7.1.14',
      '',
      '- 7.3.0: Graylog2/graylog2-server#500',
      '- 7.1.14: Graylog2/graylog2-server#501',
    ].join('\n')]);
  });

  it('writes nothing on a re-run', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    await runTracker(env);
    env.github.writes.length = 0;

    const results = await runTracker(env);

    assert.deepEqual(env.github.writes, []);
    assert.equal(results[0].result, 'unchanged');
  });

  it('does not take over a marker comment that someone other than the bot wrote', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    env.github.addComment(OWNER, SERVER, 33, { login: 'someone', body: trackerComment('- 1.0.0: Graylog2/graylog2-server#1') });

    await runTracker(env);

    assert.deepEqual(env.github.writes.map((w) => w.type), ['create']);
    assert.doesNotMatch(env.github.writes[0].body, /1\.0\.0/);
  });

  it('merges duplicate tracker comments into the oldest and deletes the rest', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    env.github.addComment(OWNER, SERVER, 33, { login: BOT, body: trackerComment('- 7.1.14: Graylog2/graylog2-server#1') });
    env.github.addComment(OWNER, SERVER, 33, { login: BOT, body: trackerComment('- 7.3.0: Graylog2/graylog-plugin-enterprise#2') });

    await runTracker(env);

    assert.deepEqual(commentBodies(env.github, SERVER, 33), [[
      TRACKER_MARKER,
      'Delivered in release: 7.3.0, 7.1.14',
      '',
      '- 7.3.0: Graylog2/graylog-plugin-enterprise#2, Graylog2/graylog2-server#500',
      '- 7.1.14: Graylog2/graylog2-server#1',
    ].join('\n')]);
  });

  it('restores its line when a concurrent run overwrites the comment', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    let overwritten = false;
    env.github.afterWrite = async (write) => {
      if (!overwritten && write.type === 'create') {
        overwritten = true;
        const [comment] = env.github.commentsOn(OWNER, SERVER, 33);
        comment.body = trackerComment('- 7.1.14: Graylog2/graylog2-server#501');
      }
    };

    const results = await runTracker(env);

    assert.match(commentBodies(env.github, SERVER, 33)[0], /^Delivered in release: 7\.3\.0, 7\.1\.14$/m);
    assert.equal(results[0].result, 'created');
  });

  it('takes a duplicate that another run already deleted as done', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    env.github.addComment(OWNER, SERVER, 33, { login: BOT, body: trackerComment('- 7.1.14: Graylog2/graylog2-server#1') });
    env.github.addComment(OWNER, SERVER, 33, { login: BOT, body: trackerComment('- 7.1.14: Graylog2/graylog2-server#1') });
    env.github.beforeWrite = async (write) => {
      if (write.type === 'delete') {
        env.github.beforeWrite = null;
        await env.github.rest.issues.deleteComment({ owner: OWNER, repo: SERVER, comment_id: write.commentId });
      }
    };

    const results = await runTracker(env);

    assert.equal(results[0].result, 'updated');
    assert.deepEqual(commentBodies(env.github, SERVER, 33).length, 1);
    assert.match(commentBodies(env.github, SERVER, 33)[0], /7\.3\.0: Graylog2\/graylog2-server#500/);
  });

  it('writes again when another run deleted the comment it was updating', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    env.github.addComment(OWNER, SERVER, 33, { login: BOT, body: trackerComment('- 7.1.14: Graylog2/graylog2-server#1') });
    env.github.beforeWrite = async (write) => {
      if (write.type === 'update') {
        env.github.beforeWrite = null;
        const comments = env.github.commentsOn(OWNER, SERVER, 33);
        comments.splice(0, comments.length);
      }
    };

    const results = await runTracker(env);

    assert.equal(results[0].result, 'updated');
    assert.match(commentBodies(env.github, SERVER, 33)[0], /7\.3\.0: Graylog2\/graylog2-server#500/);
    assert.deepEqual(env.core.failures, []);
  });

  it('fails an issue whose comment keeps changing', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    env.github.afterWrite = async () => {
      const [comment] = env.github.commentsOn(OWNER, SERVER, 33);
      comment.body = trackerComment('- 1.0.0: Graylog2/graylog2-server#1');
    };

    const results = await runTracker(env);

    assert.equal(results[0].result, 'failed');
    assert.equal(env.core.failures.length, 1);
  });

  it('writes nothing in dry-run, and logs the line it would add but not the comment', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#33'] });
    env.github.addComment(OWNER, SERVER, 33, { login: BOT, body: trackerComment('- 7.1.14: Graylog2/graylog-plugin-enterprise#9') });

    const results = await runTracker(env, { dryRun: true });

    assert.deepEqual(env.github.writes, []);
    assert.deepEqual(results.map((r) => [r.issue, r.result]), [['Graylog2/graylog2-server#33', 'would update']]);
    const log = env.core.infos.join('\n');
    assert.match(log, /7\.3\.0: Graylog2\/graylog2-server#500/);
    assert.doesNotMatch(log, /graylog-plugin-enterprise#9/);
  });
});

describe('run: failures', () => {
  it('skips refs it cannot resolve, with a warning', async () => {
    const env = setup({
      files: [added('changelog/unreleased/pr-500.toml')],
      changelogs: { 'changelog/unreleased/pr-500.toml': 'issues = ["12a", "12"]' },
    });

    const results = await runTracker(env);

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#12']);
    assert.ok(results.some((r) => r.issue === '12a' && r.result === 'skipped'));
    assert.match(env.core.warnings.join('\n'), /12a/);
    assert.deepEqual(env.core.failures, []);
  });

  it('skips an issue in a repo the App is not installed on, without calling it, and still writes the others', async () => {
    const env = setup({ closing: ['Graylog2/support#1', 'Graylog2/graylog2-server#33'] });
    env.github.failOn(OWNER, 'support', 1, 500);

    const results = await runTracker(env, { dryRun: true });

    assert.deepEqual(results.map((r) => [r.issue, r.result]),
      [['Graylog2/support#1', 'skipped'], ['Graylog2/graylog2-server#33', 'would create']]);
    assert.match(results[0].detail, /not installed/);
    assert.deepEqual(env.core.failures, []);
  });

  it('skips an issue that does not exist in an installed repo', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#99999'] });
    env.github.failOn(OWNER, SERVER, 99999, 404);

    const results = await runTracker(env);

    assert.deepEqual([results[0].result, results[0].detail], ['skipped', 'issue not found (HTTP 404)']);
    assert.deepEqual(env.core.failures, []);
  });

  it('fails the job when the App lacks a permission on an installed repo', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#1'] });
    env.github.failOn(OWNER, SERVER, 1, 403, { on: 'write', message: 'Resource not accessible by integration' });

    const results = await runTracker(env);

    assert.equal(results[0].result, 'failed');
    assert.equal(env.core.failures.length, 1);
  });

  it('fails the job, after writing the other issues, when a write fails unexpectedly', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#1', 'Graylog2/graylog2-server#33'] });
    env.github.failOn(OWNER, SERVER, 1, 500, { on: 'write' });

    const results = await runTracker(env);

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#33']);
    assert.equal(results.find((r) => r.issue === 'Graylog2/graylog2-server#1').result, 'failed');
    assert.equal(env.core.failures.length, 1);
  });

  it('fails the job on a rate limit instead of taking it for a missing App', async () => {
    const env = setup({ closing: ['Graylog2/graylog2-server#1'] });
    env.github.failOn(OWNER, SERVER, 1, 403, { message: 'You have exceeded a secondary rate limit.' });

    const results = await runTracker(env);

    assert.equal(results[0].result, 'failed');
    assert.equal(env.core.failures.length, 1);
  });

  it('writes the changelog issues but fails the job when the closing references cannot be read', async () => {
    const env = setup({
      files: [added('changelog/unreleased/pr-500.toml')],
      changelogs: { 'changelog/unreleased/pr-500.toml': 'issues = ["12"]' },
    });
    env.github.graphqlFailure = { message: 'API rate limit exceeded', data: null };

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#12']);
    assert.equal(env.core.failures.length, 1);
    assert.match(env.core.failures[0], /closing references/);
  });

  it('uses the closing references GraphQL returned alongside an error, and skips null ones', async () => {
    const env = setup();
    env.github.graphqlFailure = {
      message: 'Could not resolve to a Repository',
      data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [
        null,
        { number: 33, repository: { nameWithOwner: 'Graylog2/graylog2-server' } },
      ] } } } },
    };

    await runTracker(env);

    assert.deepEqual(writtenIssues(env.github), ['Graylog2/graylog2-server#33']);
  });

  it('writes a summary table with one row per issue, escaping changelog text', async () => {
    const env = setup({
      files: [added('changelog/unreleased/pr-500.toml')],
      changelogs: { 'changelog/unreleased/pr-500.toml': 'issues = ["<a href=https://example.com>x</a>", "33"]' },
    });

    await runTracker(env);

    const [table] = env.core.summaryTables;
    assert.equal(table.length, 3);
    assert.deepEqual(table[2].slice(0, 2), ['Graylog2/graylog2-server#33', 'created']);
    const cells = JSON.stringify(table) + env.core.summaryRaw.join('');
    assert.doesNotMatch(cells, /<a /);
    assert.match(cells, /&lt;a href=https:\/\/example\.com&gt;/);
  });
});
