// Pure functions, kept apart from the API calls in run.js so the tests can run offline.

const TRACKER_MARKER = '<!-- release-tracker -->';
const TRACKER_LABEL = 'Delivered in release';

const SNAPSHOT_VERSION_RE = /^(\d+\.\d+\.\d+)-SNAPSHOT$/;
const RELEASE_LINE_RE = /^- (\d+\.\d+\.\d+): (.+)$/;
// A line that starts by saying the PR is a backport: the bot's "Note: This is a
// backport of #N to", and the manual forms seen in the repos ("Backport of <url>",
// "7.2 backport of #N", "Backporting #N"). Anchored to the start of a line, after
// Markdown markers, so a passing mention later in a sentence doesn't count.
const BACKPORT_LINE_RE = /^[\s>*_]*(?:(?:please )?note[*_]*\s*[:,]?[*_\s]*)?(?:this (?:pr )?is (?:an? )?)?(?:manual )?(?:\d+\.\d+ )?backport(?:ing)?\b(?:\s+of)?(.*)$/im;
// Refs after " to " name the target branch or something else, not the source.
const BACKPORT_TARGET_RE = /\sto\s[\s\S]*$/i;
const BACKPORT_SOURCE_RE = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)|(?:([\w.-]+)\/([\w.-]+))?#(\d+)/gi;

const BARE_ISSUE_RE = /^#?(\d+)$/;
const FULL_ISSUE_RE = /^([\w.-]+)\/([\w.-]+)#(\d+)$/;
const OWNERLESS_ISSUE_RE = /^([\w.-]+)#(\d+)$/;
const ISSUE_URL_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\/?$/;

// The key must start a line or follow the closing bracket or quote of the
// previous value: at least one entry has no newline between keys, and a
// message can contain the text "issues = [".
const CHANGELOG_ISSUES_RE = /(?:^|[\]"'])[ \t]*issues[ \t]*=[ \t]*\[([^\]]*)\]/m;
const QUOTED_VALUE_RE = /"([^"]*)"|'([^']*)'/g;

function stripXmlComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * Returns the project's own <version> from a pom.xml, or null. The <parent>
 * block is removed first because its version comes first in the enterprise pom.
 */
function parseProjectVersion(pomXml) {
  const withoutParent = stripXmlComments(pomXml).replace(/<parent>[\s\S]*?<\/parent>/, '');
  const match = withoutParent.match(/<version>\s*([^<\s]+)\s*<\/version>/);
  return match ? match[1] : null;
}

/**
 * Returns X.Y.Z for an X.Y.Z-SNAPSHOT version, else null. Any other version
 * means the merge landed on a release commit, where the next release is unknown.
 */
function releaseFromVersion(version) {
  const match = (version || '').match(SNAPSHOT_VERSION_RE);
  return match ? match[1] : null;
}

function parseChangelogIssues(toml) {
  const match = toml.match(CHANGELOG_ISSUES_RE);
  if (!match) {
    return [];
  }
  return [...match[1].matchAll(QUOTED_VALUE_RE)].map((m) => m[1] ?? m[2]);
}

/**
 * Turns a ref from a changelog entry or a PR into {owner, repo, number}.
 * A bare number belongs to `home`, and "repo#N" to `home`'s owner.
 * Returns null for anything else.
 */
function resolveIssueRef(ref, home) {
  const text = String(ref ?? '').trim();
  let owner;
  let repo;
  let number;

  const bare = text.match(BARE_ISSUE_RE);
  const ownerless = text.match(OWNERLESS_ISSUE_RE);
  const full = text.match(FULL_ISSUE_RE) || text.match(ISSUE_URL_RE);
  if (bare) {
    ({ owner, repo } = home);
    number = Number(bare[1]);
  } else if (ownerless) {
    owner = home.owner;
    repo = ownerless[1];
    number = Number(ownerless[2]);
  } else if (full) {
    [, owner, repo] = full;
    number = Number(full[3]);
  } else {
    return null;
  }

  return number > 0 ? { owner, repo, number } : null;
}

function formatRef({ owner, repo, number }) {
  return `${owner}/${repo}#${number}`;
}

/** Returns the numbers of the PRs in `home` that `body` says it backports. */
function parseBackportSources(body, home) {
  const line = (body || '').match(BACKPORT_LINE_RE);
  if (!line) {
    return [];
  }
  const sources = line[1].replace(BACKPORT_TARGET_RE, '');
  const numbers = [];
  for (const m of sources.matchAll(BACKPORT_SOURCE_RE)) {
    const owner = m[1] ?? m[4];
    const repo = m[2] ?? m[5];
    const number = Number(m[3] ?? m[6]);
    const sameRepo = !owner || `${owner}/${repo}`.toLowerCase() === `${home.owner}/${home.repo}`.toLowerCase();
    if (sameRepo && number > 0 && !numbers.includes(number)) {
      numbers.push(number);
    }
  }
  return numbers;
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

function compareReleasesNewestFirst(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) {
      return pb[i] - pa[i];
    }
  }
  return 0;
}

/**
 * Reads the release lines of a tracker comment. The lines are the source of
 * truth: the header is rendered from them, and any other text is dropped.
 * @returns {Array<{release: string, prs: string[]}>}
 */
function parseTrackerComment(body) {
  let deliveries = [];
  for (const line of (body || '').split(/\r?\n/)) {
    const match = line.trim().match(RELEASE_LINE_RE);
    if (!match) {
      continue;
    }
    for (const pr of match[2].split(',').map((s) => s.trim()).filter(Boolean)) {
      deliveries = addDelivery(deliveries, match[1], pr);
    }
  }
  return deliveries;
}

/** Returns new deliveries with `pr` listed under `release`; the input is not changed. */
function addDelivery(deliveries, release, pr) {
  const result = deliveries.map((d) => ({ release: d.release, prs: [...d.prs] }));
  let entry = result.find((d) => d.release === release);
  if (!entry) {
    entry = { release, prs: [] };
    result.push(entry);
  }
  if (!entry.prs.some((p) => p.toLowerCase() === pr.toLowerCase())) {
    entry.prs.push(pr);
  }
  return result;
}

function renderTrackerComment(deliveries) {
  const sorted = [...deliveries].sort((a, b) => compareReleasesNewestFirst(a.release, b.release));
  return [
    TRACKER_MARKER,
    `${TRACKER_LABEL}: ${sorted.map((d) => d.release).join(', ')}`,
    '',
    ...sorted.map((d) => `- ${d.release}: ${d.prs.join(', ')}`),
  ].join('\n');
}

module.exports = {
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
};
