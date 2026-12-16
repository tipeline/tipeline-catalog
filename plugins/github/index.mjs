/**
 * GitHub plugin — issues and comments, pull requests and reviews, branches,
 * files, repositories, releases, organization invitations and Actions
 * workflows, via the GitHub REST API (version 2026-03-10).
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/github. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes a personal access token as `token`. Create a
 * fine-grained one at https://github.com/settings/personal-access-tokens
 * for the repositories it should reach, with these repository permissions:
 * Issues, Pull requests, Contents, Actions and Workflows (read/write);
 * Administration (read) only for the traffic actions (listPopularPaths,
 * listReferrers); Metadata (read) is added automatically. inviteToOrganization
 * also needs the organization permission Members (read/write), and the token's
 * owner must own the organization. Workflows read the token from
 * ~/.tipeline/.env as {{ _env.GITHUB_TOKEN }}.
 *
 * GitHub's "Get workflow usage" endpoint is closing down, so there is no
 * action for it.
 *
 * Repositories and issues: `repo` takes "owner/name" or the repository's URL.
 * `issue` takes a number, or an issue/pull request URL (which carries the
 * repository too, so `repo` can then stay empty).
 *
 * Usage in a task YAML: see plugins/github/examples/github-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const API_URL = 'https://api.github.com';
const API_VERSION = '2026-03-10';

// Tipeline grants a plugin the file a step names, not its folder: write access starts at
// the first folder that has to be created, and Node refuses mkdirSync (even recursive) on
// an existing folder outside the grant. So a refusal means the folder is already there.
function ensureFolderFor(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (error) {
    if (error.code !== 'ERR_ACCESS_DENIED') throw error;
  }
}

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`github.${actionName}: "${name}" param is required`);
  }
  return value;
}

// inputs are structural — a literal JSON object typed in the builder's
// textarea arrives as a string and needs parsing; a value resolved from a
// {= name =} reference is already an object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `github.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

// Lists (labels, assignees) come as an array from a {= name =} reference, a
// JSON array typed in a textarea, or a comma/newline-separated string.
function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      return JSON.parse(text).map(String).filter(Boolean);
    } catch {
      // fall through to splitting
    }
  }
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isTrue(value) {
  return value === true || value === 'true';
}

// Relative paths resolve against the task's own directory (matching the
// built-in http.downloadFile convention), not the process cwd.
function resolvePath(target, task) {
  if (path.isAbsolute(target)) return target;
  const taskFilePath = task?.getFilePath?.();
  const base = taskFilePath ? path.dirname(taskFilePath) : process.cwd();
  return path.resolve(base, target);
}

async function githubFetch(url, token, init = {}) {
  const response = await fetch(url.startsWith('http') ? url : `${API_URL}${url}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${String(token).trim()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'Tipeline',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });

  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      const data = JSON.parse(body);
      message = data.message ?? body;
      // Validation failures list what's wrong under "errors".
      const details = (data.errors ?? []).map((e) => (typeof e === 'string' ? e : e.message ?? `${e.field} ${e.code}`));
      if (details.length) message += ` (${details.join('; ')})`;
    } catch {
      // not JSON — keep the raw body
    }
    // GitHub answers 404 for repos the token can't see, not 403.
    if (response.status === 404 && /^Not Found/.test(message)) message += ' — check the name, and that the token has access to this repository';
    if (/repository is empty/i.test(message)) message += ' Add a first commit (e.g. a README) on github.com.';
    throw new Error(`GitHub API error: ${response.status} ${response.statusText} - ${message}`);
  }
  return response;
}

// "owner/name", "https://github.com/owner/name/...", "git@github.com:owner/name.git".
function repoOf(value, actionName) {
  const text = String(value ?? '').trim();
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#]|$)/.exec(text) ?? /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  if (!match) throw new Error(`github.${actionName}: "repo" must be "owner/name" or the repository's URL`);
  return `${match[1]}/${match[2]}`;
}

// The repo and number of an issue or pull request, from its URL or from the
// `repo` param plus a number.
function issueOf(params, actionName, name = 'issue') {
  const value = String(requireParam(params, name, actionName)).trim();
  const match = /github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)/.exec(value);
  if (match) return { repo: `${match[1]}/${match[2]}`, number: Number(match[3]) };
  const number = Number(value.replace(/^#/, ''));
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`github.${actionName}: "${name}" must be an issue number or its URL`);
  }
  return { repo: repoOf(requireParam(params, 'repo', actionName), actionName), number };
}

function encodePath(filePath) {
  return String(filePath).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}

// Fetches pages until `max` items. `pick` gets the list out of a page whose
// items aren't the body itself (search, workflow runs); `keep` drops items
// (issues without pull requests). Pages are a fixed size while filtering, so
// page numbers stay aligned.
async function paginate(url, token, max, pick = (body) => body, keep = null) {
  const items = [];
  for (let page = 1; items.length < max; page++) {
    const separator = url.includes('?') ? '&' : '?';
    const perPage = keep ? 100 : Math.min(max - items.length, 100);
    const body = await (await githubFetch(`${url}${separator}per_page=${perPage}&page=${page}`, token)).json();
    const list = pick(body);
    items.push(...(keep ? list.filter(keep) : list));
    if (list.length < perPage) break;
  }
  return items.slice(0, max);
}

// A workflow file name, path or URL ("ci.yml", ".github/workflows/ci.yml",
// https://github.com/o/r/actions/workflows/ci.yml) or its numeric ID.
function workflowOf(value) {
  return encodeURIComponent(String(value).trim().split(/[?#]/)[0].split('/').pop());
}

// A comment's repo and id: its URL (…/issues/5#issuecomment-123) or the id
// plus `repo`.
function commentOf(params, actionName) {
  const value = String(requireParam(params, 'comment', actionName)).trim();
  const match = /github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/\d+#issuecomment-(\d+)/.exec(value);
  if (match) return { repo: `${match[1]}/${match[2]}`, id: match[3] };
  if (!/^\d+$/.test(value)) throw new Error(`github.${actionName}: "comment" must be a comment id or its URL`);
  return { repo: repoOf(requireParam(params, 'repo', actionName), actionName), id: value };
}

// A release id, tag or URL to its numeric id. The tag endpoint doesn't see
// drafts, so a tag it can't find is looked for in the release list too.
async function releaseIdOf(repo, value, token) {
  const release = String(value).trim();
  if (/^\d+$/.test(release)) return { id: release, tag: null };
  const tag = decodeURIComponent(/\/releases\/tag\/([^/?#]+)/.exec(release)?.[1] ?? release);
  try {
    const found = await (await githubFetch(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, token)).json();
    return { id: String(found.id), tag };
  } catch (err) {
    if (!/ 404 /.test(err.message)) throw err;
    // The list can take a few seconds to include a release just created, so
    // look again before giving up.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, RELEASE_LIST_RETRY_MS));
      const draft = (await paginate(`/repos/${repo}/releases`, token, 1000)).find((r) => r.tag_name === tag);
      if (draft) return { id: String(draft.id), tag };
    }
    throw new Error(`github: no release with the tag "${tag}" (drafts included) — check the tag, or pass the release id`);
  }
}

const RELEASE_LIST_RETRY_MS = 2000;

async function defaultBranchOf(repo, token) {
  return (await (await githubFetch(`/repos/${repo}`, token)).json()).default_branch;
}

function simplifyIssue(issue) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    stateReason: issue.state_reason ?? null,
    isPullRequest: Boolean(issue.pull_request),
    author: issue.user?.login ?? null,
    assignees: (issue.assignees ?? []).map((a) => a.login),
    labels: (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)),
    comments: issue.comments ?? 0,
    body: issue.body ?? '',
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    closedAt: issue.closed_at ?? null,
    url: issue.html_url,
    repo: issue.repository_url ? issue.repository_url.split('/repos/')[1] : null,
  };
}

function simplifyPull(pull) {
  return {
    number: pull.number,
    title: pull.title,
    state: pull.state,
    draft: Boolean(pull.draft),
    merged: Boolean(pull.merged_at),
    author: pull.user?.login ?? null,
    head: pull.head?.ref,
    base: pull.base?.ref,
    labels: (pull.labels ?? []).map((l) => l.name),
    reviewers: (pull.requested_reviewers ?? []).map((r) => r.login),
    createdAt: pull.created_at,
    updatedAt: pull.updated_at,
    mergedAt: pull.merged_at ?? null,
    closedAt: pull.closed_at ?? null,
    url: pull.html_url,
  };
}

// One pull request has more than a list item: body, mergeability and size.
function simplifyPullDetails(pull) {
  return {
    ...simplifyPull(pull),
    body: pull.body ?? '',
    headSha: pull.head?.sha ?? null,
    mergeable: pull.mergeable ?? null,
    mergeableState: pull.mergeable_state ?? null,
    mergedBy: pull.merged_by?.login ?? null,
    commits: pull.commits ?? null,
    additions: pull.additions ?? null,
    deletions: pull.deletions ?? null,
    changedFiles: pull.changed_files ?? null,
  };
}

function simplifyComment(comment, number = null) {
  return {
    id: comment.id,
    issue: number ?? (Number(/\/(\d+)$/.exec(comment.issue_url ?? '')?.[1]) || null),
    author: comment.user?.login ?? null,
    body: comment.body,
    createdAt: comment.created_at,
    updatedAt: comment.updated_at ?? comment.created_at,
    url: comment.html_url,
  };
}

function simplifyReview(review) {
  return {
    id: review.id,
    state: review.state,
    author: review.user?.login ?? null,
    body: review.body ?? '',
    commit: review.commit_id ?? null,
    submittedAt: review.submitted_at ?? null,
    url: review.html_url,
  };
}

function simplifyRepo(repo) {
  return {
    name: repo.name,
    fullName: repo.full_name,
    owner: repo.owner?.login ?? null,
    description: repo.description ?? '',
    private: Boolean(repo.private),
    visibility: repo.visibility ?? (repo.private ? 'private' : 'public'),
    fork: Boolean(repo.fork),
    archived: Boolean(repo.archived),
    defaultBranch: repo.default_branch,
    language: repo.language ?? null,
    topics: repo.topics ?? [],
    stars: repo.stargazers_count ?? 0,
    forks: repo.forks_count ?? 0,
    openIssues: repo.open_issues_count ?? 0,
    license: repo.license?.spdx_id ?? null,
    homepage: repo.homepage || null,
    createdAt: repo.created_at,
    updatedAt: repo.updated_at,
    pushedAt: repo.pushed_at ?? null,
    url: repo.html_url,
  };
}

function simplifyWorkflow(workflow) {
  return {
    id: workflow.id,
    name: workflow.name,
    path: workflow.path,
    file: String(workflow.path ?? '').split('/').pop(),
    state: workflow.state,
    createdAt: workflow.created_at,
    updatedAt: workflow.updated_at,
    url: workflow.html_url,
    badgeUrl: workflow.badge_url ?? null,
  };
}

function simplifyRun(run) {
  return {
    id: run.id,
    name: run.name,
    title: run.display_title ?? null,
    workflowId: run.workflow_id,
    event: run.event,
    branch: run.head_branch,
    commit: run.head_sha,
    status: run.status,
    conclusion: run.conclusion ?? null,
    runNumber: run.run_number,
    actor: run.actor?.login ?? null,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    url: run.html_url,
  };
}

function simplifyRelease(release) {
  return {
    id: release.id,
    tag: release.tag_name,
    name: release.name ?? '',
    body: release.body ?? '',
    draft: Boolean(release.draft),
    prerelease: Boolean(release.prerelease),
    createdAt: release.created_at,
    publishedAt: release.published_at ?? null,
    url: release.html_url,
  };
}

async function setWorkflowEnabled(params, actionName, enabled) {
  const token = requireParam(params, 'token', actionName);
  const repo = repoOf(requireParam(params, 'repo', actionName), actionName);
  const workflow = workflowOf(requireParam(params, 'workflow', actionName));
  await githubFetch(`/repos/${repo}/actions/workflows/${workflow}/${enabled ? 'enable' : 'disable'}`, token, { method: 'PUT' });
  return { workflow: decodeURIComponent(workflow), enabled };
}

const TOKEN_PARAM = {
  name: 'token',
  type: 'string',
  label: 'Token',
  description: 'A personal access token, e.g. {{ _env.GITHUB_TOKEN }}.',
  required: true,
};

const REPO_PARAM = {
  name: 'repo',
  type: 'string',
  label: 'Repository',
  description: '"owner/name" or the repository URL.',
  required: true,
};

const ISSUE_PARAMS = [
  { name: 'issue', type: 'string', label: 'Issue', description: 'Issue or pull request number, or its URL, e.g. {{ issue.url }}.', required: true },
  { ...REPO_PARAM, required: false, description: '"owner/name" or URL. Empty when "Issue" is a URL.' },
];

const PULL_PARAMS = [
  { name: 'pullRequest', type: 'string', label: 'Pull request', description: 'Its number, or its URL, e.g. {{ pull.url }}.', required: true },
  { ...REPO_PARAM, required: false, description: '"owner/name" or URL. Empty when "Pull request" is a URL.' },
];

const MAX_RESULTS = (fallback, label = 'Max results') => ({ name: 'maxResults', type: 'number', label, default: fallback, min: 1, max: 1000 });

const WORKFLOW_PARAM = { name: 'workflow', type: 'string', label: 'Workflow', description: 'Its file name (ci.yml), path, URL or ID.', required: true };

export default {
  group: 'github',
  name: 'GitHub',
  description:
    'Works with GitHub issues and comments, pull requests and reviews, branches, files, repositories, releases, organization invitations and Actions workflows.',
  author: 'Tipeline',
  version: '1.1.1',
  image: 'image.png',

  actions: {
    async createIssue(params) {
      const token = requireParam(params, 'token', 'createIssue');
      const repo = repoOf(requireParam(params, 'repo', 'createIssue'), 'createIssue');
      const title = requireParam(params, 'title', 'createIssue');
      const labels = parseList(params?.labels);
      const assignees = parseList(params?.assignees);

      const response = await githubFetch(`/repos/${repo}/issues`, token, {
        method: 'POST',
        body: JSON.stringify({
          title: String(title),
          ...(params?.body ? { body: String(params.body) } : {}),
          ...(labels.length ? { labels } : {}),
          ...(assignees.length ? { assignees } : {}),
          ...(params?.milestone ? { milestone: Number(params.milestone) } : {}),
        }),
      });
      return simplifyIssue(await response.json());
    },

    async getIssue(params) {
      const token = requireParam(params, 'token', 'getIssue');
      const { repo, number } = issueOf(params, 'getIssue');
      return simplifyIssue(await (await githubFetch(`/repos/${repo}/issues/${number}`, token)).json());
    },

    // GitHub search syntax; the repo/state/type params are added as
    // qualifiers so simple searches don't need to know the syntax.
    async searchIssues(params) {
      const token = requireParam(params, 'token', 'searchIssues');
      const max = Math.min(Math.max(Number(params?.maxResults) || 30, 1), 1000);
      const qualifiers = [String(params?.query ?? '').trim()];
      if (params?.repo) qualifiers.push(`repo:${repoOf(params.repo, 'searchIssues')}`);
      if (params?.state && params.state !== 'all') qualifiers.push(`state:${params.state}`);
      if (params?.type === 'issue') qualifiers.push('is:issue');
      if (params?.type === 'pr') qualifiers.push('is:pr');
      const q = qualifiers.filter(Boolean).join(' ');
      if (!q) throw new Error('github.searchIssues: pass a "query" or a "repo" to search in');
      // The search API needs is:issue or is:pr; default to both.
      const fullQuery = /\b(is|type):(issue|pr|pull-request)\b/.test(q) ? q : `${q} (is:issue OR is:pr)`;

      const query = new URLSearchParams({ q: fullQuery, advanced_search: 'true' });
      if (params?.sort && params.sort !== 'best-match') {
        query.set('sort', params.sort);
        query.set('order', params?.order || 'desc');
      }
      const items = await paginate(`/search/issues?${query}`, token, Math.min(max, 1000), (body) => body.items ?? []);
      return items.map(simplifyIssue);
    },

    async updateIssue(params) {
      const token = requireParam(params, 'token', 'updateIssue');
      const { repo, number } = issueOf(params, 'updateIssue');
      const body = {};
      if (params?.title) body.title = String(params.title);
      if (params?.body) body.body = String(params.body);
      if (params?.state && params.state !== 'unchanged') {
        body.state = params.state === 'open' ? 'open' : 'closed';
        if (params.state === 'not_planned') body.state_reason = 'not_planned';
        if (params.state === 'completed') body.state_reason = 'completed';
      }
      if (params?.labels !== undefined && params?.labels !== '') body.labels = parseList(params.labels);
      if (params?.assignees !== undefined && params?.assignees !== '') body.assignees = parseList(params.assignees);
      const addLabels = parseList(params?.addLabels);
      if (Object.keys(body).length === 0 && addLabels.length === 0) {
        throw new Error('github.updateIssue: nothing to change — pass a title, body, state, labels, addLabels or assignees');
      }

      let issue;
      if (Object.keys(body).length) {
        issue = await (await githubFetch(`/repos/${repo}/issues/${number}`, token, { method: 'PATCH', body: JSON.stringify(body) })).json();
      }
      if (addLabels.length) {
        await githubFetch(`/repos/${repo}/issues/${number}/labels`, token, { method: 'POST', body: JSON.stringify({ labels: addLabels }) });
        issue = await (await githubFetch(`/repos/${repo}/issues/${number}`, token)).json();
      }
      return simplifyIssue(issue);
    },

    async addComment(params) {
      const token = requireParam(params, 'token', 'addComment');
      const { repo, number } = issueOf(params, 'addComment');
      const text = requireParam(params, 'body', 'addComment');
      const comment = await (
        await githubFetch(`/repos/${repo}/issues/${number}/comments`, token, { method: 'POST', body: JSON.stringify({ body: String(text) }) })
      ).json();
      return simplifyComment(comment, number);
    },

    // Edits an issue or pull request comment (the conversation kind, not a
    // review comment on a line of code).
    async editComment(params) {
      const token = requireParam(params, 'token', 'editComment');
      const { repo, id } = commentOf(params, 'editComment');
      const text = requireParam(params, 'body', 'editComment');
      const comment = await (
        await githubFetch(`/repos/${repo}/issues/comments/${id}`, token, { method: 'PATCH', body: JSON.stringify({ body: String(text) }) })
      ).json();
      return simplifyComment(comment);
    },

    // The repository's issues, filtered without search syntax. GitHub's issue
    // list includes pull requests; they're left out unless asked for.
    async listIssues(params) {
      const token = requireParam(params, 'token', 'listIssues');
      const repo = repoOf(requireParam(params, 'repo', 'listIssues'), 'listIssues');
      const max = Math.min(Math.max(Number(params?.maxResults) || 30, 1), 1000);
      const query = new URLSearchParams({
        state: params?.state || 'open',
        sort: params?.sort || 'created',
        direction: params?.order || 'desc',
      });
      const labels = parseList(params?.labels);
      if (labels.length) query.set('labels', labels.join(','));
      if (params?.assignee) query.set('assignee', String(params.assignee).trim().replace(/^@/, ''));
      if (params?.creator) query.set('creator', String(params.creator).trim().replace(/^@/, ''));
      if (params?.since) query.set('since', new Date(params.since).toISOString());
      const keep = isTrue(params?.includePullRequests) ? null : (item) => !item.pull_request;
      const issues = await paginate(`/repos/${repo}/issues?${query}`, token, max, undefined, keep);
      return issues.map(simplifyIssue);
    },

    async lockIssue(params) {
      const token = requireParam(params, 'token', 'lockIssue');
      const { repo, number } = issueOf(params, 'lockIssue');
      const reason = params?.reason && params.reason !== 'none' ? params.reason : null;
      await githubFetch(`/repos/${repo}/issues/${number}/lock`, token, {
        method: 'PUT',
        body: JSON.stringify(reason ? { lock_reason: reason } : {}),
      });
      return { locked: true, issue: number, repo, reason };
    },

    async unlockIssue(params) {
      const token = requireParam(params, 'token', 'unlockIssue');
      const { repo, number } = issueOf(params, 'unlockIssue');
      await githubFetch(`/repos/${repo}/issues/${number}/lock`, token, { method: 'DELETE' });
      return { locked: false, issue: number, repo };
    },

    async listPullRequests(params) {
      const token = requireParam(params, 'token', 'listPullRequests');
      const repo = repoOf(requireParam(params, 'repo', 'listPullRequests'), 'listPullRequests');
      const max = Math.min(Math.max(Number(params?.maxResults) || 30, 1), 1000);
      const query = new URLSearchParams({ state: params?.state || 'open', sort: 'updated', direction: 'desc' });
      if (params?.base) query.set('base', String(params.base));
      if (params?.head) {
        // The API wants "owner:branch"; accept a bare branch name.
        const head = String(params.head);
        query.set('head', head.includes(':') ? head : `${repo.split('/')[0]}:${head}`);
      }
      const pulls = await paginate(`/repos/${repo}/pulls?${query}`, token, max);
      return pulls.map(simplifyPull);
    },

    async createPullRequest(params) {
      const token = requireParam(params, 'token', 'createPullRequest');
      const repo = repoOf(requireParam(params, 'repo', 'createPullRequest'), 'createPullRequest');
      const head = String(requireParam(params, 'head', 'createPullRequest')).trim();
      const title = requireParam(params, 'title', 'createPullRequest');
      const base = params?.base ? String(params.base).trim() : await defaultBranchOf(repo, token);
      const pull = await (
        await githubFetch(`/repos/${repo}/pulls`, token, {
          method: 'POST',
          body: JSON.stringify({
            title: String(title),
            head,
            base,
            ...(params?.body ? { body: String(params.body) } : {}),
            draft: isTrue(params?.draft),
            maintainer_can_modify: !(params?.maintainerCanModify === false || params?.maintainerCanModify === 'false'),
          }),
        })
      ).json();
      return simplifyPullDetails(pull);
    },

    // The pull request's details, or its changes as a unified diff or as
    // patches (one per commit, the git format-patch format).
    async getPullRequest(params) {
      const token = requireParam(params, 'token', 'getPullRequest');
      const { repo, number } = issueOf(params, 'getPullRequest', 'pullRequest');
      const format = params?.format || 'details';
      if (format === 'diff' || format === 'patch') {
        const response = await githubFetch(`/repos/${repo}/pulls/${number}`, token, {
          headers: { Accept: `application/vnd.github.${format}` },
        });
        return { number, repo, format, content: await response.text() };
      }
      return simplifyPullDetails(await (await githubFetch(`/repos/${repo}/pulls/${number}`, token)).json());
    },

    async updatePullRequest(params) {
      const token = requireParam(params, 'token', 'updatePullRequest');
      const { repo, number } = issueOf(params, 'updatePullRequest', 'pullRequest');
      const body = {};
      if (params?.title) body.title = String(params.title);
      if (params?.body) body.body = String(params.body);
      if (params?.base) body.base = String(params.base).trim();
      if (params?.state && params.state !== 'unchanged') body.state = params.state;
      if (Object.keys(body).length === 0) {
        throw new Error('github.updatePullRequest: nothing to change — pass a title, body, base or state');
      }
      const pull = await (
        await githubFetch(`/repos/${repo}/pulls/${number}`, token, { method: 'PATCH', body: JSON.stringify(body) })
      ).json();
      return simplifyPullDetails(pull);
    },

    async mergePullRequest(params) {
      const token = requireParam(params, 'token', 'mergePullRequest');
      const { repo, number } = issueOf(params, 'mergePullRequest', 'pullRequest');
      const method = params?.method || 'merge';
      const response = await githubFetch(`/repos/${repo}/pulls/${number}/merge`, token, {
        method: 'PUT',
        body: JSON.stringify({
          merge_method: method,
          ...(params?.commitTitle ? { commit_title: String(params.commitTitle) } : {}),
          ...(params?.commitMessage ? { commit_message: String(params.commitMessage) } : {}),
          // Refuses to merge when the branch moved on since this commit.
          ...(params?.sha ? { sha: String(params.sha) } : {}),
        }),
      });
      const result = await response.json();
      return { merged: Boolean(result.merged), number, repo, method, commit: result.sha ?? null, message: result.message ?? '' };
    },

    // Reviews. GitHub doesn't let the author approve or request changes on
    // their own pull request; "comment" always works.
    async createReview(params) {
      const token = requireParam(params, 'token', 'createReview');
      const { repo, number } = issueOf(params, 'createReview', 'pullRequest');
      const event = params?.event || 'comment';
      if (event !== 'approve' && !params?.body) {
        throw new Error(`github.createReview: "body" param is required to ${event === 'comment' ? 'comment' : 'request changes'}`);
      }
      const review = await (
        await githubFetch(`/repos/${repo}/pulls/${number}/reviews`, token, {
          method: 'POST',
          body: JSON.stringify({
            event: event.toUpperCase(),
            ...(params?.body ? { body: String(params.body) } : {}),
            ...(params?.commit ? { commit_id: String(params.commit) } : {}),
          }),
        })
      ).json();
      return simplifyReview(review);
    },

    async getReview(params) {
      const token = requireParam(params, 'token', 'getReview');
      const { repo, number } = issueOf(params, 'getReview', 'pullRequest');
      const id = requireParam(params, 'review', 'getReview');
      return simplifyReview(await (await githubFetch(`/repos/${repo}/pulls/${number}/reviews/${encodeURIComponent(id)}`, token)).json());
    },

    async listReviews(params) {
      const token = requireParam(params, 'token', 'listReviews');
      const { repo, number } = issueOf(params, 'listReviews', 'pullRequest');
      const max = Math.min(Math.max(Number(params?.maxResults) || 30, 1), 1000);
      const reviews = await paginate(`/repos/${repo}/pulls/${number}/reviews`, token, max);
      return reviews.map(simplifyReview);
    },

    // Only a review's text can change once it's submitted.
    async updateReview(params) {
      const token = requireParam(params, 'token', 'updateReview');
      const { repo, number } = issueOf(params, 'updateReview', 'pullRequest');
      const id = requireParam(params, 'review', 'updateReview');
      const text = requireParam(params, 'body', 'updateReview');
      const review = await (
        await githubFetch(`/repos/${repo}/pulls/${number}/reviews/${encodeURIComponent(id)}`, token, {
          method: 'PUT',
          body: JSON.stringify({ body: String(text) }),
        })
      ).json();
      return simplifyReview(review);
    },

    async createBranch(params) {
      const token = requireParam(params, 'token', 'createBranch');
      const repo = repoOf(requireParam(params, 'repo', 'createBranch'), 'createBranch');
      const name = String(requireParam(params, 'branch', 'createBranch')).trim().replace(/^refs\/heads\//, '');
      // "from" can be a branch, tag or commit; the commits endpoint turns any
      // of them into a sha.
      const from = params?.from ? String(params.from).trim() : await defaultBranchOf(repo, token);
      const sha = /^[0-9a-f]{40}$/i.test(from)
        ? from
        : (await (await githubFetch(`/repos/${repo}/commits/${encodeURIComponent(from)}`, token)).json()).sha;
      await githubFetch(`/repos/${repo}/git/refs`, token, {
        method: 'POST',
        body: JSON.stringify({ ref: `refs/heads/${name}`, sha }),
      });
      return { branch: name, from, sha, url: `https://github.com/${repo}/tree/${encodePath(name)}` };
    },

    async deleteBranch(params) {
      const token = requireParam(params, 'token', 'deleteBranch');
      const repo = repoOf(requireParam(params, 'repo', 'deleteBranch'), 'deleteBranch');
      const name = String(requireParam(params, 'branch', 'deleteBranch')).trim().replace(/^refs\/heads\//, '');
      await githubFetch(`/repos/${repo}/git/refs/heads/${encodePath(name)}`, token, { method: 'DELETE' });
      return { deleted: true, branch: name };
    },

    async getFile(params, task) {
      const token = requireParam(params, 'token', 'getFile');
      const repo = repoOf(requireParam(params, 'repo', 'getFile'), 'getFile');
      const filePath = requireParam(params, 'path', 'getFile');
      const ref = params?.ref ? `?ref=${encodeURIComponent(params.ref)}` : '';
      const url = `/repos/${repo}/contents/${encodePath(filePath)}${ref}`;

      const meta = await (await githubFetch(url, token)).json();
      if (Array.isArray(meta)) {
        throw new Error(`github.getFile: "${filePath}" is a folder (it has ${meta.length} entries); give a file path`);
      }
      if (meta.type !== 'file') throw new Error(`github.getFile: "${filePath}" is a ${meta.type}, not a file`);
      // Files over 1 MB come without content; fetch them raw.
      let buffer;
      if (meta.content) buffer = Buffer.from(meta.content, 'base64');
      else buffer = Buffer.from(await (await githubFetch(url, token, { headers: { Accept: 'application/vnd.github.raw' } })).arrayBuffer());

      const info = { path: meta.path, name: meta.name, sha: meta.sha, size: meta.size, url: meta.html_url };
      if (params?.saveTo) {
        let outputPath = resolvePath(params.saveTo, task);
        if (fs.existsSync(outputPath) && fs.lstatSync(outputPath).isDirectory()) outputPath = path.join(outputPath, meta.name);
        ensureFolderFor(outputPath);
        await fs.promises.writeFile(outputPath, buffer);
        return { ...info, savedTo: outputPath };
      }
      // Text when it decodes cleanly, base64 otherwise.
      const text = buffer.toString('utf8');
      const isText = !text.includes('�') && !text.includes('\u0000');
      return isText ? { ...info, encoding: 'utf8', content: text } : { ...info, encoding: 'base64', content: buffer.toString('base64') };
    },

    // A folder's entries. With `recursive`, everything under it, from the git
    // tree (one request, up to GitHub's 100,000 entries).
    async listFiles(params) {
      const token = requireParam(params, 'token', 'listFiles');
      const repo = repoOf(requireParam(params, 'repo', 'listFiles'), 'listFiles');
      const folder = String(params?.path ?? '').trim().replace(/^\/+|\/+$/g, '');

      if (isTrue(params?.recursive)) {
        const ref = params?.ref ? String(params.ref) : await defaultBranchOf(repo, token);
        const tree = await (await githubFetch(`/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, token)).json();
        const types = { blob: 'file', tree: 'dir', commit: 'submodule' };
        return (tree.tree ?? [])
          .filter((entry) => !folder || entry.path.startsWith(`${folder}/`))
          .map((entry) => ({
            path: entry.path,
            name: entry.path.split('/').pop(),
            type: entry.mode === '120000' ? 'symlink' : types[entry.type] ?? entry.type,
            size: entry.size ?? null,
            sha: entry.sha,
            url: `https://github.com/${repo}/${entry.type === 'tree' ? 'tree' : 'blob'}/${encodePath(ref)}/${encodePath(entry.path)}`,
          }));
      }

      const ref = params?.ref ? `?ref=${encodeURIComponent(params.ref)}` : '';
      const entries = await (await githubFetch(`/repos/${repo}/contents${folder ? `/${encodePath(folder)}` : ''}${ref}`, token)).json();
      if (!Array.isArray(entries)) throw new Error(`github.listFiles: "${folder}" is a ${entries.type}, not a folder; use getFile`);
      return entries.map((entry) => ({ path: entry.path, name: entry.name, type: entry.type, size: entry.size ?? null, sha: entry.sha, url: entry.html_url }));
    },

    async getRepository(params) {
      const token = requireParam(params, 'token', 'getRepository');
      const repo = repoOf(requireParam(params, 'repo', 'getRepository'), 'getRepository');
      return simplifyRepo(await (await githubFetch(`/repos/${repo}`, token)).json());
    },

    // Repositories of a user or organization; empty = every repository the
    // token can reach (its owner's, and those shared with it).
    async listRepositories(params) {
      const token = requireParam(params, 'token', 'listRepositories');
      const max = Math.min(Math.max(Number(params?.maxResults) || 30, 1), 1000);
      const owner = String(params?.owner ?? '').trim().replace(/^@/, '').replace(/^https?:\/\/github\.com\//, '').replace(/\/.*$/, '');
      const query = new URLSearchParams({ sort: params?.sort || 'updated', direction: params?.sort === 'full_name' ? 'asc' : 'desc' });
      let url = '/user/repos';
      if (owner) {
        const account = await (await githubFetch(`/users/${encodeURIComponent(owner)}`, token)).json();
        if (account.type === 'Organization') {
          url = `/orgs/${encodeURIComponent(owner)}/repos`;
          query.set('type', 'all');
        } else {
          // /users/{name}/repos only lists public repositories, even the
          // token owner's own; for them, /user/repos includes the private ones.
          const me = await (await githubFetch('/user', token)).json();
          if (String(me.login).toLowerCase() === owner.toLowerCase()) query.set('affiliation', 'owner');
          else {
            url = `/users/${encodeURIComponent(owner)}/repos`;
            query.set('type', 'all');
          }
        }
      }
      const repos = await paginate(`${url}?${query}`, token, max);
      return repos.map(simplifyRepo);
    },

    // GitHub's detected license; { found: false } when there is none.
    async getLicense(params) {
      const token = requireParam(params, 'token', 'getLicense');
      const repo = repoOf(requireParam(params, 'repo', 'getLicense'), 'getLicense');
      let data;
      try {
        data = await (await githubFetch(`/repos/${repo}/license`, token)).json();
      } catch (err) {
        if (/ 404 /.test(err.message)) return { found: false, repo };
        throw err;
      }
      return {
        found: true,
        repo,
        key: data.license?.key ?? null,
        name: data.license?.name ?? null,
        spdxId: data.license?.spdx_id ?? null,
        path: data.path,
        url: data.html_url,
        ...(isTrue(params?.includeContent) ? { content: Buffer.from(data.content ?? '', 'base64').toString('utf8') } : {}),
      };
    },

    // GitHub's community checklist: README, license, contributing guide,
    // code of conduct, templates, and a health percentage.
    async getCommunityProfile(params) {
      const token = requireParam(params, 'token', 'getCommunityProfile');
      const repo = repoOf(requireParam(params, 'repo', 'getCommunityProfile'), 'getCommunityProfile');
      const profile = await (await githubFetch(`/repos/${repo}/community/profile`, token)).json();
      const files = profile.files ?? {};
      const linkOf = (file) => file?.html_url ?? null;
      return {
        repo,
        healthPercentage: profile.health_percentage ?? null,
        description: profile.description ?? '',
        documentation: profile.documentation ?? null,
        files: {
          readme: linkOf(files.readme),
          license: linkOf(files.license),
          contributing: linkOf(files.contributing),
          codeOfConduct: linkOf(files.code_of_conduct ?? files.code_of_conduct_file),
          issueTemplate: linkOf(files.issue_template),
          pullRequestTemplate: linkOf(files.pull_request_template),
        },
        contentReportsEnabled: profile.content_reports_enabled ?? null,
        updatedAt: profile.updated_at ?? null,
      };
    },

    // Traffic (the last 14 days): needs push access, and the token's
    // Administration (read) permission.
    async listPopularPaths(params) {
      const token = requireParam(params, 'token', 'listPopularPaths');
      const repo = repoOf(requireParam(params, 'repo', 'listPopularPaths'), 'listPopularPaths');
      const paths = await (await githubFetch(`/repos/${repo}/traffic/popular/paths`, token)).json();
      return paths.map((p) => ({ path: p.path, title: p.title, views: p.count, uniqueVisitors: p.uniques }));
    },

    async listReferrers(params) {
      const token = requireParam(params, 'token', 'listReferrers');
      const repo = repoOf(requireParam(params, 'repo', 'listReferrers'), 'listReferrers');
      const referrers = await (await githubFetch(`/repos/${repo}/traffic/popular/referrers`, token)).json();
      return referrers.map((r) => ({ referrer: r.referrer, views: r.count, uniqueVisitors: r.uniques }));
    },

    // Sends an invitation email (or a GitHub notification for a username).
    async inviteToOrganization(params) {
      const token = requireParam(params, 'token', 'inviteToOrganization');
      const org = String(requireParam(params, 'org', 'inviteToOrganization')).trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/.*$/, '');
      const invitee = String(requireParam(params, 'invitee', 'inviteToOrganization')).trim().replace(/^@/, '');
      const roles = { member: 'direct_member', admin: 'admin', billing_manager: 'billing_manager' };
      const body = { role: roles[params?.role || 'member'] ?? 'direct_member' };
      if (invitee.includes('@')) body.email = invitee;
      else body.invitee_id = (await (await githubFetch(`/users/${encodeURIComponent(invitee)}`, token)).json()).id;
      let response;
      try {
        response = await githubFetch(`/orgs/${encodeURIComponent(org)}/invitations`, token, { method: 'POST', body: JSON.stringify(body) });
      } catch (err) {
        // GitHub matches an email to any account that has it among its
        // verified addresses, so a member's other address is refused too.
        if (/already a part of this organization/i.test(err.message)) {
          throw new Error(
            `${err.message}. "${invitee}" is, or belongs to a GitHub account that is, already in ${org}; invite someone else, or check the addresses at github.com/settings/emails`
          );
        }
        throw err;
      }
      const invitation = await response.json();
      return {
        id: invitation.id,
        org,
        login: invitation.login ?? null,
        email: invitation.email ?? null,
        role: invitation.role,
        createdAt: invitation.created_at,
      };
    },

    // Creates the file, or updates it after looking up its current sha (the
    // API refuses an update without it).
    async createOrUpdateFile(params, task) {
      const token = requireParam(params, 'token', 'createOrUpdateFile');
      const repo = repoOf(requireParam(params, 'repo', 'createOrUpdateFile'), 'createOrUpdateFile');
      const filePath = requireParam(params, 'path', 'createOrUpdateFile');
      let content;
      if (params?.fromFile) {
        const source = resolvePath(params.fromFile, task);
        if (!fs.existsSync(source)) throw new Error(`github.createOrUpdateFile: file not found: ${source}`);
        content = fs.readFileSync(source);
      } else if (params?.content !== undefined && params?.content !== null) {
        content = Buffer.from(String(params.content), 'utf8');
      } else {
        throw new Error('github.createOrUpdateFile: pass "content" (text) or "fromFile" (a local file to upload)');
      }
      const url = `/repos/${repo}/contents/${encodePath(filePath)}`;

      let sha = params?.sha || undefined;
      if (!sha) {
        try {
          const ref = params?.branch ? `?ref=${encodeURIComponent(params.branch)}` : '';
          sha = (await (await githubFetch(`${url}${ref}`, token)).json()).sha;
        } catch (err) {
          if (!/ 404 /.test(err.message)) throw err;
        }
      }
      const response = await githubFetch(url, token, {
        method: 'PUT',
        body: JSON.stringify({
          message: String(params?.message || `${sha ? 'Update' : 'Create'} ${filePath}`),
          content: content.toString('base64'),
          ...(sha ? { sha } : {}),
          ...(params?.branch ? { branch: String(params.branch) } : {}),
        }),
      });
      const result = await response.json();
      return {
        path: result.content?.path,
        sha: result.content?.sha,
        created: !sha,
        commit: result.commit?.sha,
        url: result.content?.html_url,
      };
    },

    async deleteFile(params) {
      const token = requireParam(params, 'token', 'deleteFile');
      const repo = repoOf(requireParam(params, 'repo', 'deleteFile'), 'deleteFile');
      const filePath = requireParam(params, 'path', 'deleteFile');
      const url = `/repos/${repo}/contents/${encodePath(filePath)}`;
      const ref = params?.branch ? `?ref=${encodeURIComponent(params.branch)}` : '';
      const sha = params?.sha || (await (await githubFetch(`${url}${ref}`, token)).json()).sha;
      const result = await (
        await githubFetch(url, token, {
          method: 'DELETE',
          body: JSON.stringify({
            message: String(params?.message || `Delete ${filePath}`),
            sha,
            ...(params?.branch ? { branch: String(params.branch) } : {}),
          }),
        })
      ).json();
      return { deleted: true, path: String(filePath), commit: result.commit?.sha };
    },

    async createRelease(params) {
      const token = requireParam(params, 'token', 'createRelease');
      const repo = repoOf(requireParam(params, 'repo', 'createRelease'), 'createRelease');
      const tag = requireParam(params, 'tag', 'createRelease');
      const response = await githubFetch(`/repos/${repo}/releases`, token, {
        method: 'POST',
        body: JSON.stringify({
          tag_name: String(tag),
          name: String(params?.name || tag),
          ...(params?.body ? { body: String(params.body) } : {}),
          ...(params?.target ? { target_commitish: String(params.target) } : {}),
          draft: isTrue(params?.draft),
          prerelease: isTrue(params?.prerelease),
          generate_release_notes: isTrue(params?.generateNotes),
        }),
      });
      return simplifyRelease(await response.json());
    },

    // By id, tag or URL; "latest" is the newest published, non-prerelease one.
    async getRelease(params) {
      const token = requireParam(params, 'token', 'getRelease');
      const repo = repoOf(requireParam(params, 'repo', 'getRelease'), 'getRelease');
      const release = String(requireParam(params, 'release', 'getRelease')).trim();
      if (release.toLowerCase() === 'latest') {
        return simplifyRelease(await (await githubFetch(`/repos/${repo}/releases/latest`, token)).json());
      }
      const { id } = await releaseIdOf(repo, release, token);
      return simplifyRelease(await (await githubFetch(`/repos/${repo}/releases/${id}`, token)).json());
    },

    async listReleases(params) {
      const token = requireParam(params, 'token', 'listReleases');
      const repo = repoOf(requireParam(params, 'repo', 'listReleases'), 'listReleases');
      const max = Math.min(Math.max(Number(params?.maxResults) || 30, 1), 1000);
      const keep = isTrue(params?.includeDrafts) ? null : (release) => !release.draft;
      const releases = await paginate(`/repos/${repo}/releases`, token, max, undefined, keep);
      return releases.map(simplifyRelease);
    },

    async updateRelease(params) {
      const token = requireParam(params, 'token', 'updateRelease');
      const repo = repoOf(requireParam(params, 'repo', 'updateRelease'), 'updateRelease');
      const body = {};
      if (params?.tag) body.tag_name = String(params.tag);
      if (params?.name) body.name = String(params.name);
      if (params?.body) body.body = String(params.body);
      if (params?.target) body.target_commitish = String(params.target);
      if (params?.status === 'draft') body.draft = true;
      if (params?.status === 'published') body.draft = false;
      if (params?.prerelease === 'yes') body.prerelease = true;
      if (params?.prerelease === 'no') body.prerelease = false;
      if (Object.keys(body).length === 0) {
        throw new Error('github.updateRelease: nothing to change — pass a tag, title, notes, target, status or prerelease');
      }
      const { id } = await releaseIdOf(repo, requireParam(params, 'release', 'updateRelease'), token);
      if (!body.tag_name) {
        // GitHub drops a draft's tag (it becomes "untagged-…") when an edit
        // doesn't repeat it, so send the current one.
        const current = await (await githubFetch(`/repos/${repo}/releases/${id}`, token)).json();
        if (current.draft) body.tag_name = current.tag_name;
      }
      const release = await (
        await githubFetch(`/repos/${repo}/releases/${id}`, token, { method: 'PATCH', body: JSON.stringify(body) })
      ).json();
      return simplifyRelease(release);
    },

    // Deleting a release leaves its tag; deleteTag removes that too.
    async deleteRelease(params) {
      const token = requireParam(params, 'token', 'deleteRelease');
      const repo = repoOf(requireParam(params, 'repo', 'deleteRelease'), 'deleteRelease');
      let { id, tag } = await releaseIdOf(repo, requireParam(params, 'release', 'deleteRelease'), token);
      if (isTrue(params?.deleteTag) && !tag) {
        tag = (await (await githubFetch(`/repos/${repo}/releases/${id}`, token)).json()).tag_name;
      }
      await githubFetch(`/repos/${repo}/releases/${id}`, token, { method: 'DELETE' });
      if (isTrue(params?.deleteTag) && tag) {
        try {
          await githubFetch(`/repos/${repo}/git/refs/tags/${encodeURIComponent(tag)}`, token, { method: 'DELETE' });
        } catch (err) {
          // A draft release never created its tag.
          if (!/ 422 | 404 /.test(err.message)) throw err;
        }
      }
      return { deleted: true, id: Number(id), tag };
    },

    async triggerWorkflow(params) {
      const token = requireParam(params, 'token', 'triggerWorkflow');
      const repo = repoOf(requireParam(params, 'repo', 'triggerWorkflow'), 'triggerWorkflow');
      // "ci.yml", ".github/workflows/ci.yml", a workflow URL, or a numeric ID.
      const workflow = decodeURIComponent(workflowOf(requireParam(params, 'workflow', 'triggerWorkflow')));
      const inputs = parseJsonParam(params?.inputs, 'inputs', 'triggerWorkflow');
      const ref = params?.ref ? String(params.ref) : await defaultBranchOf(repo, token);

      const response = await githubFetch(`/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, token, {
        method: 'POST',
        body: JSON.stringify({ ref, ...(inputs ? { inputs } : {}) }),
      });
      // This API version answers 200 with the new run; older ones 204.
      const body = response.status === 204 ? {} : await response.json().catch(() => ({}));
      return {
        triggered: true,
        workflow,
        ref,
        runId: body.workflow_run_id ?? body.id ?? null,
        url: body.html_url ?? `https://github.com/${repo}/actions/workflows/${workflow}`,
      };
    },

    async listWorkflowRuns(params) {
      const token = requireParam(params, 'token', 'listWorkflowRuns');
      const repo = repoOf(requireParam(params, 'repo', 'listWorkflowRuns'), 'listWorkflowRuns');
      const max = Math.min(Math.max(Number(params?.maxResults) || 20, 1), 1000);
      const query = new URLSearchParams();
      if (params?.branch) query.set('branch', String(params.branch));
      if (params?.status && params.status !== 'any') query.set('status', params.status);
      if (params?.event) query.set('event', String(params.event));
      const base = params?.workflow
        ? `/repos/${repo}/actions/workflows/${workflowOf(params.workflow)}/runs`
        : `/repos/${repo}/actions/runs`;
      const runs = await paginate(`${base}?${query}`, token, max, (body) => body.workflow_runs ?? []);
      return runs.map(simplifyRun);
    },

    async listWorkflows(params) {
      const token = requireParam(params, 'token', 'listWorkflows');
      const repo = repoOf(requireParam(params, 'repo', 'listWorkflows'), 'listWorkflows');
      const max = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 1000);
      const workflows = await paginate(`/repos/${repo}/actions/workflows`, token, max, (body) => body.workflows ?? []);
      return workflows.map(simplifyWorkflow);
    },

    async getWorkflow(params) {
      const token = requireParam(params, 'token', 'getWorkflow');
      const repo = repoOf(requireParam(params, 'repo', 'getWorkflow'), 'getWorkflow');
      const workflow = workflowOf(requireParam(params, 'workflow', 'getWorkflow'));
      return simplifyWorkflow(await (await githubFetch(`/repos/${repo}/actions/workflows/${workflow}`, token)).json());
    },

    // A disabled workflow keeps its file and history but no longer runs, on
    // any trigger, until it's enabled again.
    async enableWorkflow(params) {
      return setWorkflowEnabled(params, 'enableWorkflow', true);
    },

    async disableWorkflow(params) {
      return setWorkflowEnabled(params, 'disableWorkflow', false);
    },
  },

  params: {
    createIssue: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'title', type: 'string', label: 'Title', required: true },
      { name: 'body', type: 'string', component: 'textarea', label: 'Description', description: 'Markdown.' },
      { name: 'labels', type: 'variable', component: 'textarea', label: 'Labels', description: 'Comma-separated or a list. Labels that don\'t exist yet are created.' },
      { name: 'assignees', type: 'variable', component: 'textarea', label: 'Assignees', description: 'GitHub usernames, comma-separated or a list.' },
      { name: 'milestone', type: 'number', label: 'Milestone number' },
    ],
    getIssue: [TOKEN_PARAM, ...ISSUE_PARAMS],
    searchIssues: [
      TOKEN_PARAM,
      {
        name: 'query',
        type: 'string',
        label: 'Search',
        description: 'Words and GitHub qualifiers, e.g. "login bug label:bug author:ana created:>2026-01-01".',
      },
      { ...REPO_PARAM, required: false, description: 'Only in this repository ("owner/name" or URL).' },
      { name: 'type', type: 'string', label: 'Type', enum: ['both', 'issue', 'pr'], default: 'both' },
      { name: 'state', type: 'string', label: 'State', enum: ['all', 'open', 'closed'], default: 'all' },
      { name: 'sort', type: 'string', label: 'Sort by', enum: ['best-match', 'created', 'updated', 'comments'], default: 'best-match' },
      { name: 'order', type: 'string', label: 'Order', enum: ['desc', 'asc'], default: 'desc' },
      { name: 'maxResults', type: 'number', label: 'Max results', default: 30, min: 1, max: 1000 },
    ],
    updateIssue: [
      TOKEN_PARAM,
      ...ISSUE_PARAMS,
      { name: 'title', type: 'string', label: 'Title', description: 'Empty = unchanged.' },
      { name: 'body', type: 'string', component: 'textarea', label: 'Description', description: 'Empty = unchanged.' },
      {
        name: 'state',
        type: 'string',
        label: 'State',
        description: 'completed and not_planned close the issue with that reason.',
        enum: ['unchanged', 'open', 'closed', 'completed', 'not_planned'],
        default: 'unchanged',
      },
      { name: 'labels', type: 'variable', component: 'textarea', label: 'Set labels', description: 'Replaces all labels. Empty = unchanged.' },
      { name: 'addLabels', type: 'variable', component: 'textarea', label: 'Add labels', description: 'Adds these and keeps the others.' },
      { name: 'assignees', type: 'variable', component: 'textarea', label: 'Set assignees', description: 'Replaces the assignees. Empty = unchanged.' },
    ],
    addComment: [
      TOKEN_PARAM,
      ...ISSUE_PARAMS,
      { name: 'body', type: 'string', component: 'textarea', label: 'Comment', description: 'Markdown.', required: true },
    ],
    listPullRequests: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'state', type: 'string', label: 'State', enum: ['open', 'closed', 'all'], default: 'open' },
      { name: 'base', type: 'string', label: 'Into branch', description: 'Only pull requests into this branch, e.g. main.' },
      { name: 'head', type: 'string', label: 'From branch', description: 'Only pull requests from this branch ("branch" or "owner:branch").' },
      { name: 'maxResults', type: 'number', label: 'Max results', default: 30, min: 1, max: 1000 },
    ],
    getFile: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'path', type: 'string', label: 'Path', description: 'Path in the repository, e.g. docs/README.md.', required: true },
      { name: 'ref', type: 'string', label: 'Branch, tag or commit', description: 'Empty = the default branch.' },
      { name: 'saveTo', file: 'write', type: 'string', label: 'Save to', description: 'A file or folder to save it in (relative to the workflow file). Empty = return the content.' },
    ],
    createOrUpdateFile: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'path', type: 'string', label: 'Path', description: 'Path in the repository, e.g. data/report.csv.', required: true },
      { name: 'content', type: 'string', component: 'textarea', label: 'Content', description: 'The new text of the file.' },
      { name: 'fromFile', file: 'read', type: 'string', label: 'Or upload file', description: 'A local file to upload instead of Content (relative to the workflow file).' },
      { name: 'message', type: 'string', label: 'Commit message', description: 'Empty = "Create <path>" or "Update <path>".' },
      { name: 'branch', type: 'string', label: 'Branch', description: 'Empty = the default branch.' },
      { name: 'sha', type: 'string', label: 'Current sha', description: "Only to guard against overwriting someone else's change. Empty = looked up." },
    ],
    deleteFile: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'path', type: 'string', label: 'Path', required: true },
      { name: 'message', type: 'string', label: 'Commit message', description: 'Empty = "Delete <path>".' },
      { name: 'branch', type: 'string', label: 'Branch', description: 'Empty = the default branch.' },
      { name: 'sha', type: 'string', label: 'Current sha', description: 'Empty = looked up.' },
    ],
    createRelease: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'tag', type: 'string', label: 'Tag', description: 'e.g. v1.2.0. Created from Target if it doesn\'t exist.', required: true },
      { name: 'name', type: 'string', label: 'Title', description: 'Empty = the tag.' },
      { name: 'body', type: 'string', component: 'textarea', label: 'Notes', description: 'Markdown.' },
      { name: 'generateNotes', type: 'boolean', label: 'Generate notes', description: 'Let GitHub list the merged pull requests since the last release.', default: false },
      { name: 'target', type: 'string', label: 'Target', description: 'Branch or commit for a new tag. Empty = the default branch.' },
      { name: 'draft', type: 'boolean', label: 'Draft', default: false },
      { name: 'prerelease', type: 'boolean', label: 'Pre-release', default: false },
    ],
    deleteRelease: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'release', type: 'string', label: 'Release', description: 'Its id (e.g. {{ release.id }}), tag, or URL.', required: true },
      { name: 'deleteTag', type: 'boolean', label: 'Delete the tag too', default: false },
    ],
    triggerWorkflow: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'workflow', type: 'string', label: 'Workflow', description: 'Its file name (deploy.yml) or ID. It needs an "on: workflow_dispatch" trigger.', required: true },
      { name: 'ref', type: 'string', label: 'Branch or tag', description: 'Empty = the default branch.' },
      { name: 'inputs', type: 'variable', component: 'textarea', label: 'Inputs', description: 'The workflow_dispatch inputs as JSON, e.g. { "environment": "staging" }.' },
    ],
    listWorkflowRuns: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'workflow', type: 'string', label: 'Workflow', description: 'File name or ID. Empty = all workflows.' },
      { name: 'branch', type: 'string', label: 'Branch' },
      { name: 'event', type: 'string', label: 'Event', description: 'e.g. push, pull_request, workflow_dispatch, schedule.' },
      {
        name: 'status',
        type: 'string',
        label: 'Status',
        enum: ['any', 'queued', 'in_progress', 'completed', 'success', 'failure', 'cancelled'],
        default: 'any',
      },
      { name: 'maxResults', type: 'number', label: 'Max runs', default: 20, min: 1, max: 1000 },
    ],
    editComment: [
      TOKEN_PARAM,
      { name: 'comment', type: 'string', label: 'Comment', description: 'Its id (e.g. {{ comment.id }}) or URL.', required: true },
      { ...REPO_PARAM, required: false, description: '"owner/name" or URL. Empty when "Comment" is a URL.' },
      { name: 'body', type: 'string', component: 'textarea', label: 'New text', description: 'Markdown.', required: true },
    ],
    listIssues: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'state', type: 'string', label: 'State', enum: ['open', 'closed', 'all'], default: 'open' },
      { name: 'labels', type: 'variable', component: 'textarea', label: 'Labels', description: 'Only issues with all of these, comma-separated or a list.' },
      { name: 'assignee', type: 'string', label: 'Assigned to', description: 'A username, "none" for unassigned or "*" for any assignee.' },
      { name: 'creator', type: 'string', label: 'Opened by', description: 'A username.' },
      { name: 'since', type: 'date', component: 'datetime', label: 'Updated since' },
      { name: 'sort', type: 'string', label: 'Sort by', enum: ['created', 'updated', 'comments'], default: 'created' },
      { name: 'order', type: 'string', label: 'Order', enum: ['desc', 'asc'], default: 'desc' },
      { name: 'includePullRequests', type: 'boolean', label: 'Include pull requests', default: false },
      MAX_RESULTS(30),
    ],
    lockIssue: [
      TOKEN_PARAM,
      ...ISSUE_PARAMS,
      { name: 'reason', type: 'string', label: 'Reason', enum: ['none', 'off-topic', 'too heated', 'resolved', 'spam'], default: 'none' },
    ],
    unlockIssue: [TOKEN_PARAM, ...ISSUE_PARAMS],
    createPullRequest: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'head', type: 'string', label: 'From branch', description: 'The branch with the changes ("branch", or "owner:branch" from a fork).', required: true },
      { name: 'base', type: 'string', label: 'Into branch', description: 'Empty = the default branch.' },
      { name: 'title', type: 'string', label: 'Title', required: true },
      { name: 'body', type: 'string', component: 'textarea', label: 'Description', description: 'Markdown.' },
      { name: 'draft', type: 'boolean', label: 'Draft', default: false },
      { name: 'maintainerCanModify', type: 'boolean', label: 'Maintainers can edit', description: 'For pull requests from a fork.', default: true },
    ],
    getPullRequest: [
      TOKEN_PARAM,
      ...PULL_PARAMS,
      {
        name: 'format',
        type: 'string',
        label: 'Return',
        description: 'details: title, state, mergeability, size. diff: the changes as one unified diff. patch: one patch per commit.',
        enum: ['details', 'diff', 'patch'],
        default: 'details',
      },
    ],
    updatePullRequest: [
      TOKEN_PARAM,
      ...PULL_PARAMS,
      { name: 'title', type: 'string', label: 'Title', description: 'Empty = unchanged.' },
      { name: 'body', type: 'string', component: 'textarea', label: 'Description', description: 'Empty = unchanged.' },
      { name: 'base', type: 'string', label: 'Into branch', description: 'Empty = unchanged.' },
      { name: 'state', type: 'string', label: 'State', description: 'closed closes it without merging; open reopens it.', enum: ['unchanged', 'open', 'closed'], default: 'unchanged' },
    ],
    mergePullRequest: [
      TOKEN_PARAM,
      ...PULL_PARAMS,
      { name: 'method', type: 'string', label: 'Merge method', enum: ['merge', 'squash', 'rebase'], default: 'merge' },
      { name: 'commitTitle', type: 'string', label: 'Commit title', description: 'Empty = GitHub\'s default.' },
      { name: 'commitMessage', type: 'string', component: 'textarea', label: 'Commit message', description: 'Empty = GitHub\'s default.' },
      { name: 'sha', type: 'string', label: 'Expected head commit', description: 'Only merge if the branch is still at this commit, e.g. {{ pull.headSha }}.' },
    ],
    createReview: [
      TOKEN_PARAM,
      ...PULL_PARAMS,
      {
        name: 'event',
        type: 'string',
        label: 'Review',
        description: "GitHub doesn't let you approve or request changes on your own pull request.",
        enum: ['comment', 'approve', 'request_changes'],
        default: 'comment',
      },
      { name: 'body', type: 'string', component: 'textarea', label: 'Text', description: 'Markdown. Required unless approving.' },
      { name: 'commit', type: 'string', label: 'Commit', description: 'The commit reviewed. Empty = the latest.' },
    ],
    getReview: [TOKEN_PARAM, ...PULL_PARAMS, { name: 'review', type: 'string', label: 'Review id', description: 'e.g. {{ review.id }}.', required: true }],
    listReviews: [TOKEN_PARAM, ...PULL_PARAMS, MAX_RESULTS(30)],
    updateReview: [
      TOKEN_PARAM,
      ...PULL_PARAMS,
      { name: 'review', type: 'string', label: 'Review id', description: 'e.g. {{ review.id }}.', required: true },
      { name: 'body', type: 'string', component: 'textarea', label: 'New text', description: 'Markdown.', required: true },
    ],
    createBranch: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'branch', type: 'string', label: 'New branch', required: true },
      { name: 'from', type: 'string', label: 'From', description: 'A branch, tag or commit. Empty = the default branch.' },
    ],
    deleteBranch: [TOKEN_PARAM, REPO_PARAM, { name: 'branch', type: 'string', label: 'Branch', required: true }],
    listFiles: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'path', type: 'string', label: 'Folder', description: 'e.g. docs. Empty = the top folder.' },
      { name: 'ref', type: 'string', label: 'Branch, tag or commit', description: 'Empty = the default branch.' },
      { name: 'recursive', type: 'boolean', label: 'Include subfolders', default: false },
    ],
    getRepository: [TOKEN_PARAM, REPO_PARAM],
    listRepositories: [
      TOKEN_PARAM,
      { name: 'owner', type: 'string', label: 'User or organization', description: 'Empty = every repository the token can reach.' },
      { name: 'sort', type: 'string', label: 'Sort by', enum: ['updated', 'pushed', 'created', 'full_name'], default: 'updated' },
      MAX_RESULTS(30),
    ],
    getLicense: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'includeContent', type: 'boolean', label: 'Include the license text', default: false },
    ],
    getCommunityProfile: [TOKEN_PARAM, REPO_PARAM],
    listPopularPaths: [TOKEN_PARAM, REPO_PARAM],
    listReferrers: [TOKEN_PARAM, REPO_PARAM],
    inviteToOrganization: [
      TOKEN_PARAM,
      { name: 'org', type: 'string', label: 'Organization', description: 'Its name, e.g. acme.', required: true },
      { name: 'invitee', type: 'string', label: 'Email or username', description: 'GitHub emails them an invitation.', required: true },
      { name: 'role', type: 'string', label: 'Role', enum: ['member', 'admin', 'billing_manager'], default: 'member' },
    ],
    getRelease: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'release', type: 'string', label: 'Release', description: 'Its id, tag or URL, or "latest".', required: true },
    ],
    listReleases: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'includeDrafts', type: 'boolean', label: 'Include drafts', default: false },
      MAX_RESULTS(30),
    ],
    updateRelease: [
      TOKEN_PARAM,
      REPO_PARAM,
      { name: 'release', type: 'string', label: 'Release', description: 'Its id (e.g. {{ release.id }}), tag, or URL.', required: true },
      { name: 'tag', type: 'string', label: 'New tag', description: 'Empty = unchanged.' },
      { name: 'name', type: 'string', label: 'Title', description: 'Empty = unchanged.' },
      { name: 'body', type: 'string', component: 'textarea', label: 'Notes', description: 'Empty = unchanged.' },
      { name: 'target', type: 'string', label: 'Target', description: 'Branch or commit for a tag that doesn\'t exist yet. Empty = unchanged.' },
      { name: 'status', type: 'string', label: 'Status', description: 'published publishes a draft.', enum: ['unchanged', 'draft', 'published'], default: 'unchanged' },
      { name: 'prerelease', type: 'string', label: 'Pre-release', enum: ['unchanged', 'yes', 'no'], default: 'unchanged' },
    ],
    listWorkflows: [TOKEN_PARAM, REPO_PARAM, MAX_RESULTS(100, 'Max workflows')],
    getWorkflow: [TOKEN_PARAM, REPO_PARAM, WORKFLOW_PARAM],
    enableWorkflow: [TOKEN_PARAM, REPO_PARAM, WORKFLOW_PARAM],
    disableWorkflow: [TOKEN_PARAM, REPO_PARAM, WORKFLOW_PARAM],
  },

  returns: {
    createIssue: 'object',
    getIssue: 'object',
    searchIssues: 'array',
    updateIssue: 'object',
    addComment: 'object',
    listPullRequests: 'array',
    getFile: 'object',
    createOrUpdateFile: 'object',
    deleteFile: 'object',
    createRelease: 'object',
    deleteRelease: 'object',
    triggerWorkflow: 'object',
    listWorkflowRuns: 'array',
    editComment: 'object',
    listIssues: 'array',
    lockIssue: 'object',
    unlockIssue: 'object',
    createPullRequest: 'object',
    getPullRequest: 'object',
    updatePullRequest: 'object',
    mergePullRequest: 'object',
    createReview: 'object',
    getReview: 'object',
    listReviews: 'array',
    updateReview: 'object',
    createBranch: 'object',
    deleteBranch: 'object',
    listFiles: 'array',
    getRepository: 'object',
    listRepositories: 'array',
    getLicense: 'object',
    getCommunityProfile: 'object',
    listPopularPaths: 'array',
    listReferrers: 'array',
    inviteToOrganization: 'object',
    getRelease: 'object',
    listReleases: 'array',
    updateRelease: 'object',
    listWorkflows: 'array',
    getWorkflow: 'object',
    enableWorkflow: 'object',
    disableWorkflow: 'object',
  },

  docs: {
    createIssue: {
      description: 'Opens an issue with labels and assignees. Returns number, title, state, url and more.',
      example:
        "- group: github\n  name: createIssue\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    title: 'Broken link on /pricing'\n    body: 'Found by the nightly check.'\n    labels: bug, website\n  destination: issue",
    },
    getIssue: {
      description: 'Returns one issue or pull request: title, state, labels, assignees, body, dates and url.',
      example:
        "- group: github\n  name: getIssue\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    issue: 'https://github.com/acme/website/issues/42'\n  destination: issue",
    },
    searchIssues: {
      description: 'Searches issues and pull requests with GitHub search syntax. Returns a list of issues (number, title, state, labels, url, repo...).',
      example:
        "- group: github\n  name: searchIssues\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    query: 'label:bug no:assignee'\n    repo: acme/website\n    state: open\n    type: issue\n  destination: bugs",
    },
    updateIssue: {
      description: 'Changes an issue: title, description, open/closed (with a reason), labels and assignees.',
      example:
        "- group: github\n  name: updateIssue\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    issue: '{{ issue.url }}'\n    state: completed\n    addLabels: done",
    },
    addComment: {
      description: 'Comments on an issue or pull request. Returns the comment id and url.',
      example:
        "- group: github\n  name: addComment\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    issue: '{{ issue.url }}'\n    body: Fixed in the latest deploy.",
    },
    listPullRequests: {
      description: 'Lists pull requests, most recently updated first, with number, title, branches, draft/merged, labels and url.',
      example:
        "- group: github\n  name: listPullRequests\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    state: open\n  destination: pulls",
    },
    getFile: {
      description: "Reads a file: returns path, sha, size, url and its content (text, or base64 for binary files), or saves it to disk.",
      example:
        "- group: github\n  name: getFile\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    path: data/prices.json\n  destination: file",
    },
    createOrUpdateFile: {
      description: 'Commits a file: creates it, or replaces its content. Returns path, sha, commit and url.',
      example:
        "- group: github\n  name: createOrUpdateFile\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    path: data/report.md\n    content: '# Report'\n    message: Update the report\n  destination: saved",
    },
    deleteFile: {
      description: 'Deletes a file with a commit.',
      example:
        "- group: github\n  name: deleteFile\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    path: data/old.md",
    },
    createRelease: {
      description: 'Creates a release (and its tag), optionally a draft or pre-release with generated notes. Returns id, tag and url.',
      example:
        "- group: github\n  name: createRelease\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    tag: v1.2.0\n    generateNotes: true\n  destination: release",
    },
    deleteRelease: {
      description: 'Deletes a release, and optionally its tag.',
      example:
        "- group: github\n  name: deleteRelease\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    release: '{{ release.id }}'\n    deleteTag: true",
    },
    triggerWorkflow: {
      description: 'Starts a GitHub Actions workflow that has a workflow_dispatch trigger, with inputs.',
      example:
        "- group: github\n  name: triggerWorkflow\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    workflow: deploy.yml\n    inputs: '{\"environment\": \"staging\"}'\n  destination: run",
    },
    listWorkflowRuns: {
      description: 'Lists recent GitHub Actions runs with status, conclusion, branch, commit and url.',
      example:
        "- group: github\n  name: listWorkflowRuns\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    workflow: deploy.yml\n    maxResults: 5\n  destination: runs",
    },
    editComment: {
      description: 'Changes the text of an issue or pull request comment. Returns the comment.',
      example:
        "- group: github\n  name: editComment\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    comment: '{{ comment.url }}'\n    body: Fixed in v1.2.1.",
    },
    listIssues: {
      description:
        "Lists a repository's issues by state, labels, assignee, author and date, newest first. Pull requests are left out unless asked for.",
      example:
        "- group: github\n  name: listIssues\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    labels: bug\n    assignee: none\n  destination: issues",
    },
    lockIssue: {
      description: 'Locks the conversation of an issue or pull request, so only collaborators can comment.',
      example:
        "- group: github\n  name: lockIssue\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    issue: '{{ issue.url }}'\n    reason: resolved",
    },
    unlockIssue: {
      description: 'Unlocks the conversation of an issue or pull request.',
      example: "- group: github\n  name: unlockIssue\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    issue: '{{ issue.url }}'",
    },
    createPullRequest: {
      description: 'Opens a pull request from one branch into another. Returns number, title, branches, mergeability and url.',
      example:
        "- group: github\n  name: createPullRequest\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    head: fix/pricing-link\n    base: main\n    title: Fix the pricing link\n  destination: pull",
    },
    getPullRequest: {
      description: 'Returns one pull request (state, branches, mergeability, size, body), or its changes as a diff or patch.',
      example:
        "- group: github\n  name: getPullRequest\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    pullRequest: 'https://github.com/acme/website/pull/12'\n    format: diff\n  destination: changes",
    },
    updatePullRequest: {
      description: 'Changes a pull request: title, description, target branch, or closes or reopens it.',
      example:
        "- group: github\n  name: updatePullRequest\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    pullRequest: '{{ pull.url }}'\n    state: closed",
    },
    mergePullRequest: {
      description: 'Merges a pull request (merge commit, squash or rebase). Returns merged and the commit sha.',
      example:
        "- group: github\n  name: mergePullRequest\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    pullRequest: '{{ pull.url }}'\n    method: squash\n  destination: merge",
    },
    createReview: {
      description: 'Reviews a pull request: comment, approve or request changes. Returns the review id, state and url.',
      example:
        "- group: github\n  name: createReview\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    pullRequest: '{{ pull.url }}'\n    event: approve\n    body: Looks good.\n  destination: review",
    },
    getReview: {
      description: 'Returns one review of a pull request: state, author, text and url.',
      example:
        "- group: github\n  name: getReview\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    pullRequest: '{{ pull.url }}'\n    review: '{{ review.id }}'\n  destination: review",
    },
    listReviews: {
      description: "Lists a pull request's reviews, oldest first, with state (APPROVED, CHANGES_REQUESTED, COMMENTED), author and text.",
      example:
        "- group: github\n  name: listReviews\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    pullRequest: '{{ pull.url }}'\n  destination: reviews",
    },
    updateReview: {
      description: 'Changes the text of a review.',
      example:
        "- group: github\n  name: updateReview\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    pullRequest: '{{ pull.url }}'\n    review: '{{ review.id }}'\n    body: Looks good, thanks!",
    },
    createBranch: {
      description: 'Creates a branch from another branch, a tag or a commit. Returns its name, sha and url.',
      example:
        "- group: github\n  name: createBranch\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    branch: fix/pricing-link\n    from: main\n  destination: branch",
    },
    deleteBranch: {
      description: 'Deletes a branch.',
      example:
        "- group: github\n  name: deleteBranch\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    branch: fix/pricing-link",
    },
    listFiles: {
      description: 'Lists the files and folders in a folder (or everything under it), with path, type, size and url.',
      example:
        "- group: github\n  name: listFiles\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    path: docs\n    recursive: true\n  destination: files",
    },
    getRepository: {
      description: 'Returns a repository: description, visibility, default branch, language, topics, stars, forks, open issues, license and dates.',
      example:
        "- group: github\n  name: getRepository\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n  destination: repository",
    },
    listRepositories: {
      description: "Lists a user's or organization's repositories, or every repository the token can reach, most recently updated first.",
      example:
        "- group: github\n  name: listRepositories\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    owner: acme\n  destination: repositories",
    },
    getLicense: {
      description: "Returns the repository's license as GitHub detects it (name, SPDX id, file), or found: false.",
      example:
        "- group: github\n  name: getLicense\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n  destination: license",
    },
    getCommunityProfile: {
      description: "Returns GitHub's community checklist for a public repository: health percentage, and links to the README, license, contributing guide, code of conduct and templates.",
      example:
        "- group: github\n  name: getCommunityProfile\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n  destination: profile",
    },
    listPopularPaths: {
      description: "Lists the repository's 10 most viewed pages over the last 14 days, with views and unique visitors.",
      example:
        "- group: github\n  name: listPopularPaths\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n  destination: paths",
    },
    listReferrers: {
      description: 'Lists the 10 sites that sent the most visitors over the last 14 days, with views and unique visitors.',
      example:
        "- group: github\n  name: listReferrers\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n  destination: referrers",
    },
    inviteToOrganization: {
      description: 'Invites someone to an organization by email or username; GitHub sends them the invitation. Needs an organization owner.',
      example:
        "- group: github\n  name: inviteToOrganization\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    org: acme\n    invitee: ana@example.com\n  destination: invitation",
    },
    getRelease: {
      description: 'Returns one release by id, tag or URL, or the latest one: tag, title, notes, draft/pre-release, dates and url.',
      example:
        "- group: github\n  name: getRelease\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    release: latest\n  destination: release",
    },
    listReleases: {
      description: 'Lists releases, newest first, with tag, title, notes, dates and url.',
      example:
        "- group: github\n  name: listReleases\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    maxResults: 5\n  destination: releases",
    },
    updateRelease: {
      description: "Changes a release's tag, title or notes, publishes a draft, or marks it as a pre-release.",
      example:
        "- group: github\n  name: updateRelease\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    release: '{{ release.id }}'\n    status: published",
    },
    listWorkflows: {
      description: "Lists the repository's Actions workflows with id, name, file, state (active or disabled) and url.",
      example:
        "- group: github\n  name: listWorkflows\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n  destination: workflows",
    },
    getWorkflow: {
      description: 'Returns one Actions workflow: id, name, file, state and url.',
      example:
        "- group: github\n  name: getWorkflow\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    workflow: deploy.yml\n  destination: workflow",
    },
    enableWorkflow: {
      description: 'Turns a disabled Actions workflow back on.',
      example:
        "- group: github\n  name: enableWorkflow\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    workflow: nightly.yml",
    },
    disableWorkflow: {
      description: 'Turns an Actions workflow off: it keeps its file and history but no longer runs.',
      example:
        "- group: github\n  name: disableWorkflow\n  params:\n    token: '{{ _env.GITHUB_TOKEN }}'\n    repo: acme/website\n    workflow: nightly.yml",
    },
  },
};
