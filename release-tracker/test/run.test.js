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

const snapshotPom = (version) => `<project><artifactId>graylog-parent</artifactId><version>${version}</version></project>`;

function mergedPr({ number = 500, body = '', repo = SERVER, mergeSha = MERGE_SHA, merged = true } = {}) {
  return {
    payload: {
      pull_request: {
        number,
        merged,
        body,
        merge_commit_sha: mergeSha,
        base: { ref: 'master', repo: { name: repo, owner: { login: OWNER } } },
      },
    },
  };
}

function setup({ version = '7.3.0-SNAPSHOT', pr = {}, files = [], closing = [], changelogs = {} } = {}) {
  const github = new FakeGitHub(BOT);
  const core = new FakeCore();
  const context = mergedPr(pr);
  const repo = pr.repo || SERVER;
  const number = pr.number || 500;
  github.setFile(OWNER, repo, MERGE_SHA, 'pom.xml', snapshotPom(version));
  github.addPull(OWNER, repo, number, { data: { body: pr.body || '', merge_commit_sha: MERGE_SHA }, files, closing });
  for (const [path, text] of Object.entries(changelogs)) {
    github.setFile(OWNER, repo, MERGE_SHA, path, text);
  }
  return { github, core, context };
}

const added = (filename) => ({ filename, status: 'added' });

function bodiesByIssue(github) {
  return Object.fromEntries(github.writes.map((w) => [w.issue.toLowerCase(), w.body]));
}

describe('run', () => {
  it('comments on the issues from added changelog entries and closing refs, once each', async () => {
    const { github, core, context } = setup({
      files: [added('changelog/unreleased/pr-500.toml')],
      changelogs: { 'changelog/unreleased/pr-500.toml': `type = "f"\nissues = ["11", "Graylog2/graylog-plugin-enterprise#22"]` },
      closing: ['Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#33'],
    });

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes.map((w) => [w.type, w.issue]).sort(), [
      ['create', 'Graylog2/graylog-plugin-enterprise#22'],
      ['create', 'Graylog2/graylog2-server#11'],
      ['create', 'Graylog2/graylog2-server#33'],
    ]);
    assert.equal(github.writes[0].body,
      `${TRACKER_MARKER}\nDelivered in release: 7.3.0\n\n- 7.3.0: Graylog2/graylog2-server#500`);
    assert.deepEqual(core.failures, []);
  });

  it('ignores changelog files the PR modified but did not add', async () => {
    const { github, core, context } = setup({
      files: [{ filename: 'changelog/unreleased/pr-1.toml', status: 'modified' }],
      changelogs: { 'changelog/unreleased/pr-1.toml': 'issues = ["11"]' },
      closing: ['Graylog2/graylog2-server#33'],
    });

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes.map((w) => w.issue), ['Graylog2/graylog2-server#33']);
  });

  it('writes nothing and warns when the pom version is not a snapshot', async () => {
    const { github, core, context } = setup({ version: '7.3.0', closing: ['Graylog2/graylog2-server#33'] });

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes, []);
    assert.match(core.warnings.join('\n'), /7\.3\.0/);
  });

  it('does nothing for a PR that was closed without merging', async () => {
    const { github, core, context } = setup({ pr: { merged: false }, closing: ['Graylog2/graylog2-server#33'] });

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes, []);
  });

  it('logs and stops when the PR names no issues', async () => {
    const { github, core, context } = setup();

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes, []);
    assert.match(core.infos.join('\n'), /no issues/i);
    assert.deepEqual(core.failures, []);
  });

  it('takes the issues of the original PR for a backport that names none, and lists the backport PR', async () => {
    const { github, core, context } = setup({
      version: '7.1.14-SNAPSHOT',
      pr: { number: 501, body: 'Note: This is a backport of #500 to `7.1`.' },
    });
    github.addPull(OWNER, SERVER, 500, {
      data: { merge_commit_sha: 'original-sha' },
      files: [added('changelog/unreleased/pr-500.toml')],
      closing: ['Graylog2/graylog2-server#33'],
    });
    github.setFile(OWNER, SERVER, 'original-sha', 'changelog/unreleased/pr-500.toml', 'issues = ["11"]');

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes.map((w) => w.issue).sort(), ['Graylog2/graylog2-server#11', 'Graylog2/graylog2-server#33']);
    assert.match(github.writes[0].body, /^- 7\.1\.14: Graylog2\/graylog2-server#501$/m);
  });

  it('adds a backport to the existing tracker comment instead of posting a second one', async () => {
    const { github, core, context } = setup({
      version: '7.1.14-SNAPSHOT',
      pr: { number: 501 },
      closing: ['Graylog2/graylog2-server#33'],
    });
    github.addComment(OWNER, SERVER, 33, {
      login: BOT,
      body: `${TRACKER_MARKER}\nDelivered in release: 7.3.0\n\n- 7.3.0: Graylog2/graylog2-server#500`,
    });

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.equal(github.writes.length, 1);
    assert.equal(github.writes[0].type, 'update');
    assert.equal(github.writes[0].body, [
      TRACKER_MARKER,
      'Delivered in release: 7.3.0, 7.1.14',
      '',
      '- 7.3.0: Graylog2/graylog2-server#500',
      '- 7.1.14: Graylog2/graylog2-server#501',
    ].join('\n'));
  });

  it('writes nothing on a re-run', async () => {
    const { github, core, context } = setup({ closing: ['Graylog2/graylog2-server#33'] });
    await run({ github, context, core, botLogin: BOT, dryRun: false });
    github.writes.length = 0;

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes, []);
    assert.equal(github.commentsOn(OWNER, SERVER, 33).length, 1);
  });

  it('does not take over a marker comment that someone other than the bot wrote', async () => {
    const { github, core, context } = setup({ closing: ['Graylog2/graylog2-server#33'] });
    github.addComment(OWNER, SERVER, 33, {
      login: 'someone',
      body: `${TRACKER_MARKER}\nDelivered in release: 1.0.0\n\n- 1.0.0: Graylog2/graylog2-server#1`,
    });

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.equal(github.writes.length, 1);
    assert.equal(github.writes[0].type, 'create');
    assert.doesNotMatch(github.writes[0].body, /1\.0\.0/);
  });

  it('writes nothing in dry-run, but logs what it would write', async () => {
    const { github, core, context } = setup({ closing: ['Graylog2/graylog2-server#33'] });

    const results = await run({ github, context, core, botLogin: BOT, dryRun: true });

    assert.deepEqual(github.writes, []);
    assert.deepEqual(results.map((r) => [r.issue, r.result]), [['Graylog2/graylog2-server#33', 'would create']]);
    assert.match(core.infos.join('\n'), /Delivered in release: 7\.3\.0/);
  });

  it('skips refs it cannot resolve, with a warning', async () => {
    const { github, core, context } = setup({
      files: [added('changelog/unreleased/pr-500.toml')],
      changelogs: { 'changelog/unreleased/pr-500.toml': 'issues = ["graylog-plugin-integrations#954", "12"]' },
    });

    const results = await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes.map((w) => w.issue), ['Graylog2/graylog2-server#12']);
    assert.ok(results.some((r) => r.issue === 'graylog-plugin-integrations#954' && r.result === 'skipped'));
    assert.match(core.warnings.join('\n'), /graylog-plugin-integrations#954/);
    assert.deepEqual(core.failures, []);
  });

  it('skips an issue in a repo the App cannot reach, and still writes the others', async () => {
    const { github, core, context } = setup({ closing: ['Graylog2/support#1', 'Graylog2/graylog2-server#33'] });
    github.failOn(OWNER, 'support', 1, 404);

    const results = await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes.map((w) => w.issue), ['Graylog2/graylog2-server#33']);
    assert.equal(results.find((r) => r.issue === 'Graylog2/support#1').result, 'skipped');
    assert.deepEqual(core.failures, []);
  });

  it('fails the job after writing the other issues when a write fails unexpectedly', async () => {
    const { github, core, context } = setup({ closing: ['Graylog2/graylog2-server#1', 'Graylog2/graylog2-server#33'] });
    github.failOn(OWNER, SERVER, 1, 500);

    const results = await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.deepEqual(github.writes.map((w) => w.issue), ['Graylog2/graylog2-server#33']);
    assert.equal(results.find((r) => r.issue === 'Graylog2/graylog2-server#1').result, 'failed');
    assert.equal(core.failures.length, 1);
  });

  it('writes a summary table with one row per issue', async () => {
    const { github, core, context } = setup({ closing: ['Graylog2/graylog2-server#33'] });

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    const [table] = core.summaryTables;
    assert.equal(table.length, 2);
    assert.deepEqual(table[1].slice(0, 2), ['Graylog2/graylog2-server#33', 'created']);
  });

  it('refuses to run without a bot login, which it needs to find its own comment', async () => {
    const { github, core, context } = setup({ closing: ['Graylog2/graylog2-server#33'] });

    await run({ github, context, core, botLogin: '', dryRun: false });

    assert.deepEqual(github.writes, []);
    assert.equal(core.failures.length, 1);
  });

  it('reads the release from the enterprise pom, past its parent version', async () => {
    const { github, core, context } = setup({ pr: { repo: ENTERPRISE }, closing: ['Graylog2/graylog-plugin-enterprise#9'] });
    github.setFile(OWNER, ENTERPRISE, MERGE_SHA, 'pom.xml',
      '<project><parent><version>9.9.9-SNAPSHOT</version></parent><version>7.2.4-SNAPSHOT</version></project>');

    await run({ github, context, core, botLogin: BOT, dryRun: false });

    assert.match(bodiesByIssue(github)['graylog2/graylog-plugin-enterprise#9'], /^- 7\.2\.4: Graylog2\/graylog-plugin-enterprise#500$/m);
  });
});
