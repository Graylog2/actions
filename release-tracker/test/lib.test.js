const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  parseProjectVersion,
  releaseFromVersion,
  parseChangelogIssues,
  resolveIssueRef,
  parseBackportSources,
  parseTrackerComment,
  addDelivery,
  renderTrackerComment,
  escapeHtml,
  TRACKER_MARKER,
} = require('../src/lib');

describe('parseProjectVersion', () => {
  it('reads the project version of a pom without a parent', () => {
    const pom = `<project>
      <groupId>org.graylog</groupId>
      <artifactId>graylog-parent</artifactId>
      <version>7.2.4-SNAPSHOT</version>
      <dependencies><dependency><version>1.0.0</version></dependency></dependencies>
    </project>`;
    assert.equal(parseProjectVersion(pom), '7.2.4-SNAPSHOT');
  });

  it('skips the parent version, which comes first in the enterprise pom', () => {
    const pom = `<project>
      <parent>
        <groupId>org.graylog.plugins</groupId>
        <artifactId>graylog-plugin-web-parent</artifactId>
        <version>9.9.9-SNAPSHOT</version>
      </parent>
      <artifactId>graylog-plugin-enterprise-parent</artifactId>
      <version>7.2.4-SNAPSHOT</version>
    </project>`;
    assert.equal(parseProjectVersion(pom), '7.2.4-SNAPSHOT');
  });

  it('ignores versions inside XML comments', () => {
    const pom = `<project>
      <!-- <version>1.2.3</version> -->
      <version>7.3.0-SNAPSHOT</version>
    </project>`;
    assert.equal(parseProjectVersion(pom), '7.3.0-SNAPSHOT');
  });

  it('returns null when there is no version', () => {
    assert.equal(parseProjectVersion('<project></project>'), null);
  });
});

describe('releaseFromVersion', () => {
  it('drops the -SNAPSHOT suffix', () => {
    assert.equal(releaseFromVersion('7.1.14-SNAPSHOT'), '7.1.14');
  });

  it('refuses a version on a release commit', () => {
    assert.equal(releaseFromVersion('7.1.14'), null);
  });

  it('refuses a pre-release version', () => {
    assert.equal(releaseFromVersion('7.3.0-alpha.2'), null);
    assert.equal(releaseFromVersion('7.3.0-alpha.2-SNAPSHOT'), null);
  });

  it('refuses a missing version', () => {
    assert.equal(releaseFromVersion(null), null);
  });
});

describe('parseChangelogIssues', () => {
  it('reads bare numbers and full refs', () => {
    const toml = `type = "f"
message = "Fix things."

issues = ["123", "Graylog2/graylog-plugin-enterprise#16433"]
pulls = ["456"]
`;
    assert.deepEqual(parseChangelogIssues(toml), ['123', 'Graylog2/graylog-plugin-enterprise#16433']);
  });

  it('reads an issues array that spans several lines', () => {
    const toml = `type = "f"
issues = [
  "1",
  "2",
]
`;
    assert.deepEqual(parseChangelogIssues(toml), ['1', '2']);
  });

  it('reads an issues array with no newline before the next key', () => {
    assert.deepEqual(parseChangelogIssues('issues = ["7"]type = "f"'), ['7']);
    assert.deepEqual(parseChangelogIssues('pulls = ["1"]issues = ["7"]'), ['7']);
  });

  it('accepts single quotes', () => {
    assert.deepEqual(parseChangelogIssues("issues = ['9']"), ['9']);
  });

  it('returns nothing for an empty array or a missing key', () => {
    assert.deepEqual(parseChangelogIssues('issues = []'), []);
    assert.deepEqual(parseChangelogIssues('type = "f"'), []);
  });

  it('does not read "issues" inside the message', () => {
    const toml = 'message = "Fix issues = [\\"5\\"] parsing"\nissues = ["6"]';
    assert.deepEqual(parseChangelogIssues(toml), ['6']);
  });
});

describe('resolveIssueRef', () => {
  const home = { owner: 'Graylog2', repo: 'graylog2-server' };

  it('puts a bare number in the home repo', () => {
    assert.deepEqual(resolveIssueRef('123', home), { owner: 'Graylog2', repo: 'graylog2-server', number: 123 });
    assert.deepEqual(resolveIssueRef('#123', home), { owner: 'Graylog2', repo: 'graylog2-server', number: 123 });
  });

  it('reads an owner/repo#N ref', () => {
    assert.deepEqual(resolveIssueRef('Graylog2/graylog-plugin-enterprise#16433', home),
      { owner: 'Graylog2', repo: 'graylog-plugin-enterprise', number: 16433 });
  });

  it('reads an issue URL', () => {
    assert.deepEqual(resolveIssueRef('https://github.com/Graylog2/graylog-plugin-enterprise/issues/16467', home),
      { owner: 'Graylog2', repo: 'graylog-plugin-enterprise', number: 16467 });
  });

  it('puts a repo#N ref with no owner under the home owner', () => {
    assert.deepEqual(resolveIssueRef('graylog-plugin-enterprise#16433', home),
      { owner: 'Graylog2', repo: 'graylog-plugin-enterprise', number: 16433 });
  });

  it('refuses typos', () => {
    assert.equal(resolveIssueRef('12a', home), null);
    assert.equal(resolveIssueRef('', home), null);
    assert.equal(resolveIssueRef('Graylog2/graylog2-server#0', home), null);
  });

  it('trims whitespace', () => {
    assert.deepEqual(resolveIssueRef(' 42 ', home), { owner: 'Graylog2', repo: 'graylog2-server', number: 42 });
  });
});

describe('parseBackportSources', () => {
  const home = { owner: 'Graylog2', repo: 'graylog2-server' };
  const sources = (body) => parseBackportSources(body, home);

  it('reads the original PR number from the backport bot\'s body', () => {
    assert.deepEqual(sources('Note: This is a backport of #28721 to `7.2`.\nOriginal author: @x'), [28721]);
  });

  it('reads every PR the backport bot names', () => {
    assert.deepEqual(sources('Note: This is a backport of #28313 and #28343 to `7.2`.'), [28313, 28343]);
  });

  it('accepts Markdown and any case around the note', () => {
    assert.deepEqual(sources('**Note:** This is a backport of #15830 to `7.2`.'), [15830]);
    assert.deepEqual(sources('NOTE: This is a backport of #1 to 7.2'), [1]);
    assert.deepEqual(sources('note: this is a backport of #2 to 7.2'), [2]);
  });

  it('reads a manual backport that names the PR with its repo', () => {
    assert.deepEqual(sources('Backport of Graylog2/graylog2-server#28700 to the `7.2` branch.'), [28700]);
  });

  it('reads a manual backport that links the PR', () => {
    assert.deepEqual(sources('Backport of https://github.com/Graylog2/graylog2-server/pull/28700'), [28700]);
    assert.deepEqual(sources('This is a 7.2 backport of https://github.com/Graylog2/graylog2-server/pull/5 .'), [5]);
    assert.deepEqual(sources('Note: This is a backport of #https://github.com/Graylog2/graylog2-server/pull/6 to 7.2'), [6]);
  });

  it('reads the longer manual forms', () => {
    assert.deepEqual(sources('**Please note**, this is a backport of https://github.com/Graylog2/graylog2-server/pull/27525 for 7.1'), [27525]);
    assert.deepEqual(sources('This is a manual backport of #15463 to `7.1`.'), [15463]);
    assert.deepEqual(sources('NOTE This PR is backport https://github.com/Graylog2/graylog2-server/pull/15377'), [15377]);
  });

  it('reads the short manual forms', () => {
    assert.deepEqual(sources('## Description\nBackport of #28700 to 7.2'), [28700]);
    assert.deepEqual(sources('7.2 backport of #7'), [7]);
    assert.deepEqual(sources('Backport #8'), [8]);
    assert.deepEqual(sources('Backporting #9 to 7.1'), [9]);
  });

  it('refuses a backport of a PR in another repo', () => {
    assert.deepEqual(sources('Backport of Graylog2/graylog-plugin-enterprise#1 to 7.2'), []);
    assert.deepEqual(sources('Backport of https://github.com/Graylog2/graylog-plugin-enterprise/pull/1'), []);
  });

  it('ignores refs after "to", such as an issue named later in the line', () => {
    assert.deepEqual(sources('Backport of #10 to 7.2 for #11'), [10]);
  });

  it('ignores a mention of a backport inside a sentence', () => {
    assert.deepEqual(sources('Cleanup needed after the backport of #9 to 7.1'), []);
  });

  it('returns nothing for a normal PR', () => {
    assert.deepEqual(sources('## Description\nFixes #1'), []);
    assert.deepEqual(sources(null), []);
  });
});

describe('escapeHtml', () => {
  it('escapes markup so changelog text cannot add links to the job summary', () => {
    assert.equal(escapeHtml('<a href="x">\'&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});

describe('tracker comment', () => {
  const server = (n) => `Graylog2/graylog2-server#${n}`;
  const enterprise = (n) => `Graylog2/graylog-plugin-enterprise#${n}`;

  it('renders releases newest first by semver, with a header the guard accepts', () => {
    let deliveries = [];
    deliveries = addDelivery(deliveries, '7.0.17', server(28680));
    deliveries = addDelivery(deliveries, '7.3.0', server(28642));
    deliveries = addDelivery(deliveries, '7.1.14', server(28679));
    deliveries = addDelivery(deliveries, '7.1.9', server(1));

    assert.equal(renderTrackerComment(deliveries), [
      TRACKER_MARKER,
      'Delivered in release: 7.3.0, 7.1.14, 7.1.9, 7.0.17',
      '',
      `- 7.3.0: ${server(28642)}`,
      `- 7.1.14: ${server(28679)}`,
      `- 7.1.9: ${server(1)}`,
      `- 7.0.17: ${server(28680)}`,
    ].join('\n'));
  });

  it('has a header that the guard in graylog-plugin-enterprise#16676 accepts', () => {
    // Copied from the guard's RELEASE_RE, with "Delivered" added as the design asks.
    const MD = '[`*_]*';
    const NUM = '(?:0|[1-9]\\d*)';
    const PRE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
    const SEMVER = `${NUM}\\.${NUM}\\.${NUM}` +
      `(?:-${PRE_ID}(?:\\.${PRE_ID})*)?` +
      `(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?` +
      '(?=$|[\\s,;)`*_]|\\.(?:\\s|$))';
    const SEP = `${MD}\\s*(?:,|&|\\band\\b)\\s*${MD}`;
    const guardReleaseRe = new RegExp(
      `(?:Fixed|Delivered) in release${MD}:${MD}[ \\t]*${MD}${SEMVER}(?:${SEP}${SEMVER})*`, 'im');

    let deliveries = addDelivery([], '7.3.0', server(1));
    deliveries = addDelivery(deliveries, '7.1.14', server(2));
    const header = renderTrackerComment(deliveries).split('\n')[1];
    assert.equal(header.match(guardReleaseRe)?.[0], header);
  });

  it('puts two PRs that deliver to one release on one line', () => {
    let deliveries = addDelivery([], '7.3.0', server(28642));
    deliveries = addDelivery(deliveries, '7.3.0', enterprise(16700));
    assert.match(renderTrackerComment(deliveries), new RegExp(`^- 7\\.3\\.0: ${server(28642)}, ${enterprise(16700)}$`, 'm'));
  });

  it('does not repeat a PR that is already listed, so a re-run changes nothing', () => {
    const once = addDelivery([], '7.3.0', server(28642));
    const twice = addDelivery(once, '7.3.0', 'graylog2/GRAYLOG2-SERVER#28642');
    assert.equal(renderTrackerComment(twice), renderTrackerComment(once));
  });

  it('round-trips through its own rendering', () => {
    let deliveries = addDelivery([], '7.3.0', server(1));
    deliveries = addDelivery(deliveries, '7.3.0', enterprise(2));
    deliveries = addDelivery(deliveries, '7.1.14', server(3));
    const body = renderTrackerComment(deliveries);
    assert.equal(renderTrackerComment(parseTrackerComment(body)), body);
  });

  it('keeps lines added to an existing comment and ignores text that is not a release line', () => {
    const existing = `${TRACKER_MARKER}\nDelivered in release: 7.1.14\n\n- 7.1.14: ${server(3)}\n\nSome note a human added.`;
    const deliveries = addDelivery(parseTrackerComment(existing), '7.3.0', server(4));
    assert.equal(renderTrackerComment(deliveries), [
      TRACKER_MARKER,
      'Delivered in release: 7.3.0, 7.1.14',
      '',
      `- 7.3.0: ${server(4)}`,
      `- 7.1.14: ${server(3)}`,
    ].join('\n'));
  });

  it('does not change the deliveries it was given', () => {
    const original = addDelivery([], '7.3.0', server(1));
    const snapshot = JSON.stringify(original);
    addDelivery(original, '7.3.0', server(2));
    addDelivery(original, '7.1.0', server(3));
    assert.equal(JSON.stringify(original), snapshot);
  });
});
