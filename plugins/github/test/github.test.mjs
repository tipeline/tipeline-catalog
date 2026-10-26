import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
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
