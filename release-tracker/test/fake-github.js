// An in-memory stand-in for the parts of the github-script `github` and `core`
// objects the tracker uses.

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function repoKey(owner, repo) {
  return `${owner}/${repo}`.toLowerCase();
}

class FakeGitHub {
  constructor(botLogin) {
    this.botLogin = botLogin;
    this.files = new Map();
    this.pulls = new Map();
    this.comments = new Map();
    this.failures = new Map();
    this.writes = [];
    this.nextCommentId = 1000;

    this.rest = {
      repos: {
        getContent: async ({ owner, repo, path, ref }) => {
          const text = this.files.get(`${repoKey(owner, repo)}@${ref}:${path}`);
          if (text === undefined) {
            throw httpError(404, `Not Found: ${path}@${ref}`);
          }
          return { data: { content: Buffer.from(text).toString('base64'), encoding: 'base64' } };
        },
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
          this.failIfAsked(owner, repo, issue_number);
          return { data: this.commentsOn(owner, repo, issue_number).map((c) => ({ ...c })) };
        },
        createComment: async ({ owner, repo, issue_number, body }) => {
          const comment = { id: this.nextCommentId++, body, user: { login: this.botLogin } };
          this.commentsOn(owner, repo, issue_number).push(comment);
          this.writes.push({ type: 'create', issue: `${owner}/${repo}#${issue_number}`, body });
          return { data: comment };
        },
        updateComment: async ({ owner, repo, comment_id, body }) => {
          for (const [key, list] of this.comments) {
            const comment = list.find((c) => c.id === comment_id);
            if (comment && key.startsWith(`${repoKey(owner, repo)}#`)) {
              comment.body = body;
              this.writes.push({ type: 'update', issue: key, commentId: comment_id, body });
              return { data: comment };
            }
          }
          throw httpError(404, `No comment ${comment_id}`);
        },
      },
    };
  }

  async paginate(method, params) {
    return (await method(params)).data;
  }

  async graphql(query, { owner, repo, number }) {
    const pr = this.pulls.get(`${repoKey(owner, repo)}#${number}`);
    const nodes = (pr?.closing || []).map((ref) => {
      const [nameWithOwner, n] = ref.split('#');
      return { number: Number(n), repository: { nameWithOwner } };
    });
    return { repository: { pullRequest: { closingIssuesReferences: { nodes } } } };
  }

  setFile(owner, repo, ref, path, text) {
    this.files.set(`${repoKey(owner, repo)}@${ref}:${path}`, text);
  }

  addPull(owner, repo, number, { data = {}, files = [], closing = [] }) {
    this.pulls.set(`${repoKey(owner, repo)}#${number}`, { data: { number, ...data }, files, closing });
  }

  addComment(owner, repo, issueNumber, { login, body }) {
    this.commentsOn(owner, repo, issueNumber).push({ id: this.nextCommentId++, body, user: { login } });
  }

  commentsOn(owner, repo, issueNumber) {
    const key = `${repoKey(owner, repo)}#${issueNumber}`;
    if (!this.comments.has(key)) {
      this.comments.set(key, []);
    }
    return this.comments.get(key);
  }

  failOn(owner, repo, issueNumber, status) {
    this.failures.set(`${repoKey(owner, repo)}#${issueNumber}`, status);
  }

  failIfAsked(owner, repo, issueNumber) {
    const status = this.failures.get(`${repoKey(owner, repo)}#${issueNumber}`);
    if (status) {
      throw httpError(status, `HTTP ${status}`);
    }
  }
}

class FakeCore {
  constructor() {
    this.infos = [];
    this.warnings = [];
    this.failures = [];
    this.summaryTables = [];
    const summary = {
      addHeading: () => summary,
      addRaw: () => summary,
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
