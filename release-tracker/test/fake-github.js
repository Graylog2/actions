// An in-memory stand-in for the parts of the github-script `github` and `core`
// objects the tracker uses.

function httpError(status, message, headers = {}) {
  return Object.assign(new Error(message), { status, response: { status, headers, data: { message } } });
}

function repoKey(owner, repo) {
  return `${owner}/${repo}`.toLowerCase();
}

function issueKey(owner, repo, number) {
  return `${repoKey(owner, repo)}#${number}`;
}

class FakeGitHub {
  constructor(botLogin) {
    this.botLogin = botLogin;
    this.files = new Map();
    this.pulls = new Map();
    this.comments = new Map();
    this.failures = new Map();
    this.graphqlFailure = null;
    this.beforeWrite = null;
    this.afterWrite = null;
    this.installedRepos = ['Graylog2/graylog2-server', 'Graylog2/graylog-plugin-enterprise'];
    this.workflowRuns = [];
    this.comparisons = new Map();
    this.branches = new Set();
    this.writes = [];
    this.nextCommentId = 1000;

    this.rest = {
      repos: {
        getContent: async ({ owner, repo, path, ref, mediaType }) => {
          const text = this.files.get(`${repoKey(owner, repo)}@${ref}:${path}`);
          if (text === undefined) {
            throw httpError(404, `Not Found: ${path}@${ref}`);
          }
          // Like the real API for files over 1 MB: only the raw format has the content.
          if (mediaType?.format !== 'raw') {
            return { data: { content: '', encoding: 'none' } };
          }
          return { data: text };
        },
        compareCommitsWithBasehead: async ({ owner, repo, basehead }) => {
          const comparison = this.comparisons.get(`${repoKey(owner, repo)}:${basehead}`);
          if (!comparison) {
            throw httpError(404, `No comparison ${basehead}`);
          }
          return { data: comparison };
        },
        getBranch: async ({ owner, repo, branch }) => {
          if (!this.branches.has(`${repoKey(owner, repo)}:${branch}`)) {
            throw httpError(404, 'Branch not found');
          }
          return { data: { name: branch } };
        },
        listPullRequestsAssociatedWithCommit: async ({ owner, repo, commit_sha }) => {
          const data = [...this.pulls.values()]
            .filter((pr) => pr.repoKey === repoKey(owner, repo) && pr.commits.includes(commit_sha))
            .map((pr) => pr.data);
          return { data };
        },
      },
      actions: {
        listWorkflowRuns: async ({ owner, repo, workflow_id, branch, event }) => {
          const workflow_runs = this.workflowRuns.filter((r) => r.repoKey === repoKey(owner, repo) &&
            r.workflow_id === workflow_id && r.head_branch === branch && r.event === event);
          return { data: { total_count: workflow_runs.length, workflow_runs } };
        },
      },
      apps: {
        listReposAccessibleToInstallation: async () => ({
          data: this.installedRepos.map((fullName) => ({ full_name: fullName })),
        }),
      },
      pulls: {
        get: async ({ owner, repo, pull_number }) => {
          const pr = this.pulls.get(`${repoKey(owner, repo)}#${pull_number}`);
          if (!pr) {
            throw httpError(404, `No PR ${pull_number}`);
          }
          return { data: pr.data };
        },
        listFiles: async ({ owner, repo, pull_number }) => {
          const pr = this.pulls.get(`${repoKey(owner, repo)}#${pull_number}`);
          return { data: pr ? pr.files : [] };
        },
      },
      issues: {
        listComments: async ({ owner, repo, issue_number }) => {
          this.failIfAsked(owner, repo, issue_number, 'list');
          return { data: this.commentsOn(owner, repo, issue_number).map((c) => ({ ...c, user: { ...c.user } })) };
        },
        createComment: async ({ owner, repo, issue_number, body }) => {
          this.failIfAsked(owner, repo, issue_number, 'write');
          await this.beforeWrite?.({ type: 'create', issue: `${owner}/${repo}#${issue_number}` });
          const comment = { id: this.nextCommentId++, body, user: { login: this.botLogin } };
          this.commentsOn(owner, repo, issue_number).push(comment);
          await this.recordWrite({ type: 'create', issue: `${owner}/${repo}#${issue_number}`, body });
          return { data: comment };
        },
        updateComment: async ({ owner, repo, comment_id, body }) => {
          await this.beforeWrite?.({ type: 'update', commentId: comment_id });
          const [key, comment] = this.findComment(owner, repo, comment_id);
          comment.body = body;
          await this.recordWrite({ type: 'update', issue: key, commentId: comment_id, body });
          return { data: comment };
        },
        deleteComment: async ({ owner, repo, comment_id }) => {
          await this.beforeWrite?.({ type: 'delete', commentId: comment_id });
          const [key, comment] = this.findComment(owner, repo, comment_id);
          const list = this.comments.get(key);
          list.splice(list.indexOf(comment), 1);
          await this.recordWrite({ type: 'delete', issue: key, commentId: comment_id });
          return { data: {} };
        },
      },
    };
  }

  async paginate(method, params) {
    return (await method(params)).data;
  }

  async graphql(query, { owner, repo, number }) {
    if (this.graphqlFailure) {
      throw Object.assign(new Error(this.graphqlFailure.message), { data: this.graphqlFailure.data });
    }
    const pr = this.pulls.get(`${repoKey(owner, repo)}#${number}`);
    const nodes = (pr?.closing || []).map((ref) => {
      const [nameWithOwner, n] = ref.split('#');
      return { number: Number(n), repository: { nameWithOwner } };
    });
    return { repository: { pullRequest: { closingIssuesReferences: { nodes } } } };
  }

  async recordWrite(write) {
    this.writes.push(write);
    if (this.afterWrite) {
      await this.afterWrite(write);
    }
  }

  findComment(owner, repo, commentId) {
    for (const [key, list] of this.comments) {
      const comment = list.find((c) => c.id === commentId);
      if (comment && key.startsWith(`${repoKey(owner, repo)}#`)) {
        return [key, comment];
      }
    }
    throw httpError(404, `No comment ${commentId}`);
  }

  /** Records a run of the triggering workflow, as listWorkflowRuns returns it. */
  addWorkflowRun(owner, repo, run) {
    this.workflowRuns.push({ repoKey: repoKey(owner, repo), event: 'push', ...run });
  }

  /** Makes compare(base...head) return `commits` (oldest first) with `status`. */
  setComparison(owner, repo, base, head, commits, status = 'ahead') {
    this.comparisons.set(`${repoKey(owner, repo)}:${base}...${head}`,
      { status, total_commits: commits.length, commits: commits.map((sha) => ({ sha })) });
  }

  addBranch(owner, repo, branch) {
    this.branches.add(`${repoKey(owner, repo)}:${branch}`);
  }

  setFile(owner, repo, ref, path, text) {
    this.files.set(`${repoKey(owner, repo)}@${ref}:${path}`, text);
  }

  /**
   * Adds a PR. A merged PR is associated with its merge commit; `commits`
   * adds other commits it contains, as the real API does for open PRs.
   */
  addPull(owner, repo, number, { data = {}, files = [], closing = [], commits = [] }) {
    const prData = { number, body: '', merged_at: null, merge_commit_sha: null, base: { ref: 'master' }, ...data };
    const associated = [...commits];
    if (prData.merged_at && prData.merge_commit_sha) {
      associated.push(prData.merge_commit_sha);
    }
    this.pulls.set(`${repoKey(owner, repo)}#${number}`,
      { repoKey: repoKey(owner, repo), data: prData, files, closing, commits: associated });
  }

  addComment(owner, repo, issueNumber, { login, body }) {
    this.commentsOn(owner, repo, issueNumber).push({ id: this.nextCommentId++, body, user: { login } });
  }

  commentsOn(owner, repo, issueNumber) {
    const key = issueKey(owner, repo, issueNumber);
    if (!this.comments.has(key)) {
      this.comments.set(key, []);
    }
    return this.comments.get(key);
  }

  /** Makes listing (`on: 'list'`) or writing (`on: 'write'`) comments on an issue fail. */
  failOn(owner, repo, issueNumber, status, { on = 'list', message = `HTTP ${status}`, headers = {} } = {}) {
    this.failures.set(`${issueKey(owner, repo, issueNumber)}:${on}`, { status, message, headers });
  }

  failIfAsked(owner, repo, issueNumber, on) {
    const failure = this.failures.get(`${issueKey(owner, repo, issueNumber)}:${on}`);
    if (failure) {
      throw httpError(failure.status, failure.message, failure.headers);
    }
  }
}

class FakeCore {
  constructor() {
    this.infos = [];
    this.warnings = [];
    this.failures = [];
    this.summaryTables = [];
    this.summaryRaw = [];
    const summary = {
      addHeading: () => summary,
      addRaw: (text) => {
        this.summaryRaw.push(text);
        return summary;
      },
      addTable: (rows) => {
        this.summaryTables.push(rows);
        return summary;
      },
      write: async () => summary,
    };
    this.summary = summary;
  }

  info(message) {
    this.infos.push(message);
  }

  warning(message) {
    this.warnings.push(message);
  }

  setFailed(message) {
    this.failures.push(message);
  }
}

module.exports = { FakeGitHub, FakeCore };
