import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, pluginDirOf, runUnderFileGrants, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'ghp_test';
let fetchMock;

afterEach(() => fetchMock?.restore());

const issue = (number, extra = {}) => ({
  number,
  title: `Issue ${number}`,
  state: 'open',
  user: { login: 'ana' },
  labels: [{ name: 'bug' }],
  assignees: [],
  html_url: `https://github.com/acme/web/issues/${number}`,
  repository_url: 'https://api.github.com/repos/acme/web',
  ...extra,
});

test('createIssue takes a repo URL and comma lists, and sends the API version', async () => {
  fetchMock = mockFetch(() => ({ status: 201, json: issue(5) }));

  const result = await actions.createIssue({
    token,
    repo: 'https://github.com/acme/web.git',
    title: 'Broken',
    labels: 'bug, website',
    assignees: '["ana"]',
  });

  const [call] = fetchMock.calls;
  assert.equal(call.url.pathname, '/repos/acme/web/issues');
  assert.equal(call.headers.authorization, 'Bearer ghp_test');
  assert.equal(call.headers['x-github-api-version'], '2026-03-10');
  assert.deepEqual(call.json(), { title: 'Broken', labels: ['bug', 'website'], assignees: ['ana'] });
  assert.equal(result.number, 5);
  assert.equal(result.repo, 'acme/web');
  assert.deepEqual(result.labels, ['bug']);
});

test('an issue URL gives the repo; a bare number needs one', async () => {
  fetchMock = mockFetch(() => ({ json: issue(42, { pull_request: {} }) }));
  const result = await actions.getIssue({ token, issue: 'https://github.com/acme/web/pull/42' });
  assert.equal(fetchMock.calls[0].url.pathname, '/repos/acme/web/issues/42');
  assert.equal(result.isPullRequest, true);
  await assert.rejects(actions.getIssue({ token, issue: '42' }), /github\.getIssue: "repo" param is required/);
});

test('searchIssues builds qualifiers and pages up to maxResults', async () => {
  fetchMock = mockFetch((call) => {
    const page = Number(call.url.searchParams.get('page'));
    const perPage = Number(call.url.searchParams.get('per_page'));
    return { json: { total_count: 500, items: Array.from({ length: perPage }, (_, i) => issue(page * 1000 + i)) } };
  });

  const results = await actions.searchIssues({ token, query: 'login', repo: 'acme/web', state: 'open', maxResults: 150 });

  assert.equal(results.length, 150);
  const first = fetchMock.calls[0].url.searchParams;
  assert.equal(first.get('q'), 'login repo:acme/web state:open (is:issue OR is:pr)');
  assert.equal(first.get('advanced_search'), 'true');
  assert.equal(first.get('per_page'), '100');
  assert.equal(fetchMock.calls[1].url.searchParams.get('per_page'), '50');
});

test('searchIssues keeps an explicit is:pr and adds sort', async () => {
  fetchMock = mockFetch(() => ({ json: { items: [] } }));
  await actions.searchIssues({ token, query: 'is:pr author:ana', sort: 'updated' });
  const q = fetchMock.calls[0].url.searchParams;
  assert.equal(q.get('q'), 'is:pr author:ana');
  assert.equal(q.get('sort'), 'updated');
  assert.equal(q.get('order'), 'desc');
});

test('updateIssue closes as not planned and adds labels without replacing', async () => {
  fetchMock = mockFetch(() => ({ json: issue(7, { state: 'closed', state_reason: 'not_planned' }) }));
  const result = await actions.updateIssue({ token, issue: '7', repo: 'acme/web', state: 'not_planned', addLabels: 'wontfix' });
  const [patch, add] = fetchMock.calls;
  assert.equal(patch.method, 'PATCH');
  assert.deepEqual(patch.json(), { state: 'closed', state_reason: 'not_planned' });
  assert.equal(add.url.pathname, '/repos/acme/web/issues/7/labels');
  assert.deepEqual(add.json(), { labels: ['wontfix'] });
  assert.equal(result.stateReason, 'not_planned');
  await assert.rejects(actions.updateIssue({ token, issue: '7', repo: 'acme/web' }), /nothing to change/);
});

test('getFile decodes text, and fetches files over 1 MB raw', async () => {
  fetchMock = mockFetch(() => ({
    json: { type: 'file', path: 'a/b.md', name: 'b.md', sha: 's1', size: 6, content: Buffer.from('Hola ñ').toString('base64') },
  }));
  const small = await actions.getFile({ token, repo: 'acme/web', path: '/a/b.md', ref: 'dev' });
  assert.equal(fetchMock.calls[0].url.pathname, '/repos/acme/web/contents/a/b.md');
  assert.equal(fetchMock.calls[0].url.searchParams.get('ref'), 'dev');
  assert.equal(small.content, 'Hola ñ');
  assert.equal(small.encoding, 'utf8');
  fetchMock.restore();

  fetchMock = mockFetch((call) =>
    call.headers.accept === 'application/vnd.github.raw'
      ? { body: Buffer.from([0, 1, 2]) }
      : { json: { type: 'file', path: 'big.bin', name: 'big.bin', sha: 's2', size: 2000000, content: '' } }
  );
  const big = await actions.getFile({ token, repo: 'acme/web', path: 'big.bin' });
  assert.equal(big.encoding, 'base64');
  assert.equal(big.content, 'AAEC');
});

test('createOrUpdateFile looks up the sha to update, and creates when there is none', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET' ? { json: { sha: 'old-sha' } } : { json: { content: { path: 'r.md', sha: 'new' }, commit: { sha: 'c1' } } }
  );
  const updated = await actions.createOrUpdateFile({ token, repo: 'acme/web', path: 'r.md', content: 'Hi', branch: 'dev' });
  const put = fetchMock.calls[1];
  assert.deepEqual(put.json(), { message: 'Update r.md', content: Buffer.from('Hi').toString('base64'), sha: 'old-sha', branch: 'dev' });
  assert.equal(updated.created, false);
  fetchMock.restore();

  fetchMock = mockFetch((call) =>
    call.method === 'GET' ? { status: 404, json: { message: 'Not Found' } } : { status: 201, json: { content: { path: 'r.md', sha: 'new' }, commit: { sha: 'c1' } } }
  );
  const created = await actions.createOrUpdateFile({ token, repo: 'acme/web', path: 'r.md', content: '' });
  assert.equal(created.created, true);
  assert.equal(fetchMock.calls[1].json().message, 'Create r.md');
});

test('triggerWorkflow uses the default branch and returns the run', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname === '/repos/acme/web'
      ? { json: { default_branch: 'main' } }
      : { json: { workflow_run_id: 99, html_url: 'https://github.com/acme/web/actions/runs/99' } }
  );
  const result = await actions.triggerWorkflow({
    token,
    repo: 'acme/web',
    workflow: '.github/workflows/deploy.yml',
    inputs: '{"environment": "staging"}',
  });
  const dispatch = fetchMock.calls[1];
  assert.equal(dispatch.url.pathname, '/repos/acme/web/actions/workflows/deploy.yml/dispatches');
  assert.deepEqual(dispatch.json(), { ref: 'main', inputs: { environment: 'staging' } });
  assert.equal(result.runId, 99);
});

test('listWorkflowRuns reads workflow_runs and filters', async () => {
  fetchMock = mockFetch(() => ({
    json: { workflow_runs: [{ id: 1, name: 'CI', status: 'completed', conclusion: 'success', head_branch: 'main', actor: { login: 'ana' } }] },
  }));
  const runs = await actions.listWorkflowRuns({ token, repo: 'acme/web', workflow: 'ci.yml', status: 'failure', branch: 'main' });
  const url = fetchMock.calls[0].url;
  assert.equal(url.pathname, '/repos/acme/web/actions/workflows/ci.yml/runs');
  assert.equal(url.searchParams.get('status'), 'failure');
  assert.equal(runs[0].conclusion, 'success');
  assert.equal(runs[0].actor, 'ana');
});

test('deleteRelease by tag deletes the release and its tag', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: { id: 12, tag_name: 'v1' } } : { status: 204 }));
  const result = await actions.deleteRelease({ token, repo: 'acme/web', release: 'https://github.com/acme/web/releases/tag/v1', deleteTag: true });
  assert.deepEqual(fetchMock.calls.map((c) => `${c.method} ${c.url.pathname}`), [
    'GET /repos/acme/web/releases/tags/v1',
    'DELETE /repos/acme/web/releases/12',
    'DELETE /repos/acme/web/git/refs/tags/v1',
  ]);
  assert.equal(result.id, 12);
});

test('errors carry GitHub\'s message and validation details', async () => {
  fetchMock = mockFetch(() => ({
    status: 422,
    json: { message: 'Validation Failed', errors: [{ resource: 'Issue', field: 'title', code: 'missing_field' }] },
  }));
  await assert.rejects(
    actions.createIssue({ token, repo: 'acme/web', title: 'x' }),
    /GitHub API error: 422 .*Validation Failed \(title missing_field\)/
  );
});

// --- 1.1.0 ---

test('listIssues leaves out pull requests and keeps paging until it has enough', async () => {
  fetchMock = mockFetch((call) => {
    const page = Number(call.url.searchParams.get('page'));
    // 100 per page, every other one a pull request.
    return { json: Array.from({ length: 100 }, (_, i) => issue(page * 1000 + i, i % 2 ? { pull_request: {} } : {})) };
  });
  const issues = await actions.listIssues({ token, repo: 'acme/web', labels: 'bug, ui', assignee: '@ana', since: '2026-01-01T00:00:00Z', maxResults: 80 });
  assert.equal(issues.length, 80);
  assert.ok(issues.every((i) => !i.isPullRequest));
  assert.equal(fetchMock.calls.length, 2);
  const q = fetchMock.calls[0].url.searchParams;
  assert.equal(q.get('labels'), 'bug,ui');
  assert.equal(q.get('assignee'), 'ana');
  assert.equal(q.get('since'), '2026-01-01T00:00:00.000Z');
  assert.equal(q.get('per_page'), '100');
});

test('lockIssue sends the reason; unlockIssue deletes the lock', async () => {
  fetchMock = mockFetch(() => ({ status: 204 }));
  await actions.lockIssue({ token, issue: 'https://github.com/acme/web/issues/3', reason: 'too heated' });
  await actions.lockIssue({ token, issue: '3', repo: 'acme/web', reason: 'none' });
  await actions.unlockIssue({ token, issue: '3', repo: 'acme/web' });
  assert.equal(fetchMock.calls[0].method, 'PUT');
  assert.equal(fetchMock.calls[0].url.pathname, '/repos/acme/web/issues/3/lock');
  assert.deepEqual(fetchMock.calls[0].json(), { lock_reason: 'too heated' });
  assert.deepEqual(fetchMock.calls[1].json(), {});
  assert.equal(fetchMock.calls[2].method, 'DELETE');
});

test('editComment takes a comment URL', async () => {
  fetchMock = mockFetch(() => ({ json: { id: 123, body: 'new', issue_url: 'https://api.github.com/repos/acme/web/issues/5', user: { login: 'ana' } } }));
  const result = await actions.editComment({ token, comment: 'https://github.com/acme/web/pull/5#issuecomment-123', body: 'new' });
  assert.equal(fetchMock.calls[0].method, 'PATCH');
  assert.equal(fetchMock.calls[0].url.pathname, '/repos/acme/web/issues/comments/123');
  assert.equal(result.issue, 5);
  await assert.rejects(actions.editComment({ token, comment: 'abc', body: 'x' }), /"comment" must be a comment id or its URL/);
});

test('createPullRequest defaults to the default branch', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname === '/repos/acme/web'
      ? { json: { default_branch: 'main' } }
      : { status: 201, json: { number: 9, title: 'T', state: 'open', head: { ref: 'feat', sha: 'abc' }, base: { ref: 'main' }, mergeable: null } }
  );
  const pull = await actions.createPullRequest({ token, repo: 'acme/web', head: 'feat', title: 'T' });
  assert.deepEqual(fetchMock.calls[1].json(), { title: 'T', head: 'feat', base: 'main', draft: false, maintainer_can_modify: true });
  assert.equal(pull.number, 9);
  assert.equal(pull.headSha, 'abc');
});

test('getPullRequest returns the diff or patch as text', async () => {
  fetchMock = mockFetch((call) => ({ text: call.headers.accept === 'application/vnd.github.diff' ? 'diff --git a/x b/x' : 'From abc' }));
  const diff = await actions.getPullRequest({ token, pullRequest: 'https://github.com/acme/web/pull/9', format: 'diff' });
  assert.equal(fetchMock.calls[0].url.pathname, '/repos/acme/web/pulls/9');
  assert.equal(diff.content, 'diff --git a/x b/x');
  const patch = await actions.getPullRequest({ token, pullRequest: '9', repo: 'acme/web', format: 'patch' });
  assert.equal(fetchMock.calls[1].headers.accept, 'application/vnd.github.patch');
  assert.equal(patch.content, 'From abc');
});

test('updatePullRequest closes; mergePullRequest squashes with a guard sha', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname.endsWith('/merge') ? { json: { merged: true, sha: 'm1', message: 'Pull Request successfully merged' } } : { json: { number: 9, state: 'closed' } }));
  const closed = await actions.updatePullRequest({ token, pullRequest: '9', repo: 'acme/web', state: 'closed' });
  assert.deepEqual(fetchMock.calls[0].json(), { state: 'closed' });
  assert.equal(closed.state, 'closed');
  await assert.rejects(actions.updatePullRequest({ token, pullRequest: '9', repo: 'acme/web' }), /nothing to change/);
  const merged = await actions.mergePullRequest({ token, pullRequest: '9', repo: 'acme/web', method: 'squash', sha: 'abc' });
  assert.equal(fetchMock.calls[1].method, 'PUT');
  assert.deepEqual(fetchMock.calls[1].json(), { merge_method: 'squash', sha: 'abc' });
  assert.equal(merged.merged, true);
  assert.equal(merged.commit, 'm1');
});

test('createReview uppercases the event and needs text to comment', async () => {
  fetchMock = mockFetch(() => ({ json: { id: 77, state: 'COMMENTED', user: { login: 'ana' }, body: 'Hi' } }));
  const review = await actions.createReview({ token, pullRequest: '9', repo: 'acme/web', body: 'Hi' });
  assert.equal(fetchMock.calls[0].url.pathname, '/repos/acme/web/pulls/9/reviews');
  assert.deepEqual(fetchMock.calls[0].json(), { event: 'COMMENT', body: 'Hi' });
  assert.equal(review.id, 77);
  await assert.rejects(actions.createReview({ token, pullRequest: '9', repo: 'acme/web', event: 'request_changes' }), /"body" param is required to request changes/);
  await actions.createReview({ token, pullRequest: '9', repo: 'acme/web', event: 'approve' });
  assert.deepEqual(fetchMock.calls[1].json(), { event: 'APPROVE' });
});

test('updateReview puts the new body', async () => {
  fetchMock = mockFetch(() => ({ json: { id: 77, state: 'COMMENTED', body: 'Edited' } }));
  await actions.updateReview({ token, pullRequest: '9', repo: 'acme/web', review: '77', body: 'Edited' });
  assert.equal(fetchMock.calls[0].method, 'PUT');
  assert.equal(fetchMock.calls[0].url.pathname, '/repos/acme/web/pulls/9/reviews/77');
});

test('createBranch resolves "from" to a sha; deleteBranch deletes the ref', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname === '/repos/acme/web') return { json: { default_branch: 'main' } };
    if (call.url.pathname === '/repos/acme/web/commits/main') return { json: { sha: 'a'.repeat(40) } };
    return { status: call.method === 'DELETE' ? 204 : 201, json: {} };
  });
  const branch = await actions.createBranch({ token, repo: 'acme/web', branch: 'feat/x' });
  assert.deepEqual(fetchMock.calls[2].json(), { ref: 'refs/heads/feat/x', sha: 'a'.repeat(40) });
  assert.equal(branch.url, 'https://github.com/acme/web/tree/feat/x');
  await actions.deleteBranch({ token, repo: 'acme/web', branch: 'refs/heads/feat/x' });
  assert.equal(fetchMock.calls[3].url.pathname, '/repos/acme/web/git/refs/heads/feat/x');
});

test('listFiles lists a folder, or the whole tree under it', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.includes('/git/trees/')
      ? {
          json: {
            tree: [
              { path: 'README.md', type: 'blob', mode: '100644', size: 5, sha: '1' },
              { path: 'docs', type: 'tree', mode: '040000', sha: '2' },
              { path: 'docs/a.md', type: 'blob', mode: '100644', size: 3, sha: '3' },
            ],
          },
        }
      : { json: [{ path: 'docs', name: 'docs', type: 'dir', sha: '2', html_url: 'u' }] }
  );
  const top = await actions.listFiles({ token, repo: 'acme/web' });
  assert.equal(fetchMock.calls[0].url.pathname, '/repos/acme/web/contents');
  assert.equal(top[0].type, 'dir');
  const all = await actions.listFiles({ token, repo: 'acme/web', path: '/docs/', ref: 'dev', recursive: 'true' });
  assert.equal(fetchMock.calls[1].url.pathname, '/repos/acme/web/git/trees/dev');
  assert.deepEqual(all.map((f) => `${f.type} ${f.path}`), ['file docs/a.md']);
});

test('listRepositories uses the org endpoint for organizations', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname === '/users/acme' ? { json: { type: 'Organization' } } : { json: [{ name: 'web', full_name: 'acme/web', private: true, owner: { login: 'acme' } }] }
  );
  const repos = await actions.listRepositories({ token, owner: 'https://github.com/acme' });
  assert.equal(fetchMock.calls[1].url.pathname, '/orgs/acme/repos');
  assert.equal(repos[0].visibility, 'private');
  fetchMock.restore();
  fetchMock = mockFetch(() => ({ json: [] }));
  await actions.listRepositories({ token });
  assert.equal(fetchMock.calls[0].url.pathname, '/user/repos');
  fetchMock.restore();

  // The token owner's own name lists their private repositories too.
  fetchMock = mockFetch((call) => {
    if (call.url.pathname === '/users/Ana') return { json: { type: 'User' } };
    if (call.url.pathname === '/user') return { json: { login: 'ana' } };
    return { json: [] };
  });
  await actions.listRepositories({ token, owner: 'Ana' });
  assert.equal(fetchMock.calls[2].url.pathname, '/user/repos');
  assert.equal(fetchMock.calls[2].url.searchParams.get('affiliation'), 'owner');
  fetchMock.restore();

  fetchMock = mockFetch((call) => {
    if (call.url.pathname === '/users/bob') return { json: { type: 'User' } };
    if (call.url.pathname === '/user') return { json: { login: 'ana' } };
    return { json: [] };
  });
  await actions.listRepositories({ token, owner: 'bob' });
  assert.equal(fetchMock.calls[2].url.pathname, '/users/bob/repos');
});

test('an empty repository says to add a first commit, not to check the name', async () => {
  fetchMock = mockFetch(() => ({ status: 404, json: { message: 'This repository is empty.' } }));
  await assert.rejects(actions.listFiles({ token, repo: 'acme/web' }), (err) => {
    assert.match(err.message, /This repository is empty\. Add a first commit/);
    assert.doesNotMatch(err.message, /check the name/);
    return true;
  });
});

test('getLicense returns found: false when there is none', async () => {
  fetchMock = mockFetch(() => ({ status: 404, json: { message: 'Not Found' } }));
  assert.deepEqual(await actions.getLicense({ token, repo: 'acme/web' }), { found: false, repo: 'acme/web' });
});

test('traffic actions rename count and uniques', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/paths') ? { json: [{ path: '/acme/web', title: 'web', count: 10, uniques: 3 }] } : { json: [{ referrer: 'google.com', count: 4, uniques: 2 }] }
  );
  assert.deepEqual(await actions.listPopularPaths({ token, repo: 'acme/web' }), [{ path: '/acme/web', title: 'web', views: 10, uniqueVisitors: 3 }]);
  assert.deepEqual(await actions.listReferrers({ token, repo: 'acme/web' }), [{ referrer: 'google.com', views: 4, uniqueVisitors: 2 }]);
});

test('inviteToOrganization invites by email, or looks up a username', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname === '/users/ana' ? { json: { id: 42 } } : { status: 201, json: { id: 1, role: 'direct_member' } }));
  await actions.inviteToOrganization({ token, org: 'acme', invitee: 'ana@example.com' });
  assert.deepEqual(fetchMock.calls[0].json(), { role: 'direct_member', email: 'ana@example.com' });
  await actions.inviteToOrganization({ token, org: 'acme', invitee: '@ana', role: 'admin' });
  assert.equal(fetchMock.calls[2].url.pathname, '/orgs/acme/invitations');
  assert.deepEqual(fetchMock.calls[2].json(), { role: 'admin', invitee_id: 42 });
});

test('a draft release is found by tag through the release list', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.includes('/releases/tags/')) return { status: 404, json: { message: 'Not Found' } };
    if (call.url.pathname === '/repos/acme/web/releases') return { json: [{ id: 5, tag_name: 'v2', draft: true }] };
    return { json: { id: 5, tag_name: 'v2', draft: false } };
  });
  const release = await actions.updateRelease({ token, repo: 'acme/web', release: 'v2', status: 'published', prerelease: 'no' });
  const patch = fetchMock.calls.at(-1);
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.url.pathname, '/repos/acme/web/releases/5');
  assert.deepEqual(patch.json(), { draft: false, prerelease: false });
  assert.equal(release.draft, false);
});

test('getRelease "latest" and listReleases without drafts', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/latest') ? { json: { id: 1, tag_name: 'v1' } } : { json: [{ id: 2, tag_name: 'v2', draft: true }, { id: 1, tag_name: 'v1' }] }
  );
  assert.equal((await actions.getRelease({ token, repo: 'acme/web', release: 'Latest' })).tag, 'v1');
  const releases = await actions.listReleases({ token, repo: 'acme/web' });
  assert.deepEqual(releases.map((r) => r.tag), ['v1']);
});

test('workflows: list, and disable/enable by URL', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'PUT' ? { status: 204 } : { json: { workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] } }
  );
  const workflows = await actions.listWorkflows({ token, repo: 'acme/web' });
  assert.equal(workflows[0].file, 'ci.yml');
  const off = await actions.disableWorkflow({ token, repo: 'acme/web', workflow: 'https://github.com/acme/web/actions/workflows/ci.yml' });
  assert.equal(fetchMock.calls[1].url.pathname, '/repos/acme/web/actions/workflows/ci.yml/disable');
  assert.deepEqual(off, { workflow: 'ci.yml', enabled: false });
  await actions.enableWorkflow({ token, repo: 'acme/web', workflow: 'ci.yml' });
  assert.equal(fetchMock.calls[2].url.pathname, '/repos/acme/web/actions/workflows/ci.yml/enable');
});

test('updateRelease repeats a draft\'s tag so GitHub keeps it', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: { id: 5, tag_name: 'v2', draft: true } } : { json: { id: 5, tag_name: 'v2', draft: true } }));
  await actions.updateRelease({ token, repo: 'acme/web', release: '5', name: 'New title' });
  assert.deepEqual(fetchMock.calls.at(-1).json(), { name: 'New title', tag_name: 'v2' });
  await assert.rejects(actions.updateRelease({ token, repo: 'acme/web', release: '5' }), /nothing to change/);
});

test('inviteToOrganization explains "already a part of this organization"', async () => {
  fetchMock = mockFetch(() => ({
    status: 422,
    json: { message: 'Validation Failed', errors: ['A user with this email address is already a part of this organization'] },
  }));
  await assert.rejects(
    actions.inviteToOrganization({ token, org: 'acme', invitee: 'ana@example.com' }),
    /already a part of this organization\)\. "ana@example\.com" is, or belongs to a GitHub account that is, already in acme/
  );
});

// Tipeline runs the plugin with access to the files a step names, not their folders.
// Saving must work run after run into a folder that exists, and into a new one.
test('getFile saves under Tipeline\'s file permissions, into an existing folder and a new one', () => {
  const dir = fs.realpathSync(tempDir());
  const save = (file) =>
    runUnderFileGrants({
      pluginDir: pluginDirOf(import.meta.url),
      action: 'getFile',
      params: { token: 'ghp_test', repo: 'acme/web', path: 'README.md', saveTo: file },
      files: [file],
      reply: () => ({ json: { type: 'file', path: 'README.md', name: 'README.md', sha: 's1', size: 4, content: Buffer.from('Hola').toString('base64') } }),
    });

  for (const file of [path.join(dir, 'readme.md'), path.join(dir, 'new', 'deeper', 'readme.md')]) {
    const saved = save(file);
    assert.equal(saved.savedTo, file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'Hola');
  }
});
