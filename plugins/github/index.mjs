/**
 * GitHub plugin — issues and comments, pull requests, files, releases and
 * Actions workflows, via the GitHub REST API (version 2026-03-10).
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/github. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes a personal access token as `token`. Create a
 * fine-grained one at https://github.com/settings/personal-access-tokens
 * for the repositories it should reach, with these repository permissions:
 * Issues (read/write), Pull requests (read), Contents (read/write), Actions
 * (read/write); Metadata (read) is added automatically. Workflows read it
 * from ~/.tipeline/.env as {{ _env.GITHUB_TOKEN }}.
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
    if (response.status === 404) message += ' — check the name, and that the token has access to this repository';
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

// Fetches pages of up to 100 until `max` items. `pick` gets the list out of
// a page whose items aren't the body itself (search, workflow runs).
async function paginate(url, token, max, pick = (body) => body) {
  const items = [];
  for (let page = 1; items.length < max; page++) {
    const separator = url.includes('?') ? '&' : '?';
    const perPage = Math.min(max - items.length, 100);
    const body = await (await githubFetch(`${url}${separator}per_page=${perPage}&page=${page}`, token)).json();
    const list = pick(body);
    items.push(...list);
    if (list.length < perPage) break;
  }
  return items.slice(0, max);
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
    url: pull.html_url,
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

export default {
  group: 'github',
  name: 'GitHub',
  description: 'Creates, searches, updates and comments on GitHub issues, lists pull requests, reads and writes files, makes releases and runs Actions workflows.',
  author: 'Tipeline',
  version: '1.0.1',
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
      return { id: comment.id, issue: number, author: comment.user?.login ?? null, body: comment.body, createdAt: comment.created_at, url: comment.html_url };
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
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        await fs.promises.writeFile(outputPath, buffer);
        return { ...info, savedTo: outputPath };
      }
      // Text when it decodes cleanly, base64 otherwise.
      const text = buffer.toString('utf8');
      const isText = !text.includes('�') && !text.includes('\u0000');
      return isText ? { ...info, encoding: 'utf8', content: text } : { ...info, encoding: 'base64', content: buffer.toString('base64') };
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

    // Deleting a release leaves its tag; deleteTag removes that too.
    async deleteRelease(params) {
      const token = requireParam(params, 'token', 'deleteRelease');
      const repo = repoOf(requireParam(params, 'repo', 'deleteRelease'), 'deleteRelease');
      const release = String(requireParam(params, 'release', 'deleteRelease')).trim();
      let id = release;
      let tag = null;
      if (!/^\d+$/.test(release)) {
        tag = /\/releases\/tag\/([^/?#]+)/.exec(release)?.[1] ?? release;
        id = (await (await githubFetch(`/repos/${repo}/releases/tags/${encodeURIComponent(decodeURIComponent(tag))}`, token)).json()).id;
      }
      if (isTrue(params?.deleteTag) && !tag) {
        tag = (await (await githubFetch(`/repos/${repo}/releases/${id}`, token)).json()).tag_name;
      }
      await githubFetch(`/repos/${repo}/releases/${id}`, token, { method: 'DELETE' });
      if (isTrue(params?.deleteTag) && tag) {
        try {
          await githubFetch(`/repos/${repo}/git/refs/tags/${encodeURIComponent(decodeURIComponent(tag))}`, token, { method: 'DELETE' });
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
      const workflow = String(requireParam(params, 'workflow', 'triggerWorkflow')).trim().split('/').pop();
      const inputs = parseJsonParam(params?.inputs, 'inputs', 'triggerWorkflow');
      let ref = params?.ref ? String(params.ref) : '';
      if (!ref) ref = (await (await githubFetch(`/repos/${repo}`, token)).json()).default_branch;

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
        ? `/repos/${repo}/actions/workflows/${encodeURIComponent(String(params.workflow).trim().split('/').pop())}/runs`
        : `/repos/${repo}/actions/runs`;
      const runs = await paginate(`${base}?${query}`, token, max, (body) => body.workflow_runs ?? []);
      return runs.map(simplifyRun);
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
  },
};
