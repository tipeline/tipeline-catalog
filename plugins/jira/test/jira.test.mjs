import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin, { markdownToAdf, adfToMarkdown } from '../index.mjs';

const { actions } = plugin;
const conn = { siteUrl: 'acme.atlassian.net/jira/your-work', auth: 'YW5hOnRvaw==' };
let fetchMock;

afterEach(() => fetchMock?.restore());

const issue = (key, fields = {}) => ({
  key,
  id: '10001',
  fields: {
    summary: 'Broken',
    status: { name: 'To Do', statusCategory: { name: 'To Do' } },
    issuetype: { name: 'Bug' },
    assignee: { displayName: 'Ana', accountId: 'acc-1' },
    labels: ['web'],
    project: { key: 'WEB' },
    description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] },
    ...fields,
  },
});

test('markdownToAdf handles headings, marks, links, lists, code and quotes', () => {
  const doc = markdownToAdf('# Title\nSome **bold**, _em_, `code` and [a link](https://x.test).\nNext line\n\n- one\n- [x] two\n\n1. first\n\n```js\nconst a = 1;\n```\n\n> quoted');
  assert.deepEqual(doc.content.map((n) => n.type), ['heading', 'paragraph', 'bulletList', 'orderedList', 'codeBlock', 'blockquote']);
  assert.deepEqual(doc.content[1].content, [
    { type: 'text', text: 'Some ' },
    { type: 'text', text: 'bold', marks: [{ type: 'strong' }] },
    { type: 'text', text: ', ' },
    { type: 'text', text: 'em', marks: [{ type: 'em' }] },
    { type: 'text', text: ', ' },
    { type: 'text', text: 'code', marks: [{ type: 'code' }] },
    { type: 'text', text: ' and ' },
    { type: 'text', text: 'a link', marks: [{ type: 'link', attrs: { href: 'https://x.test' } }] },
    { type: 'text', text: '.' },
    { type: 'hardBreak' },
    { type: 'text', text: 'Next line' },
  ]);
  assert.equal(doc.content[2].content[1].content[0].content[0].text, '☑ two');
  assert.deepEqual(doc.content[4], { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'const a = 1;' }] });
});

test('adfToMarkdown turns ADF back into Markdown-like text', () => {
  const md = '# Title\n\nSome **bold** and [a link](https://x.test).\n\n- one\n- two\n\n```js\nconst a = 1;\n```';
  assert.equal(adfToMarkdown(markdownToAdf(md)), md);
});

test('searchIssues posts JQL to /search/jql and pages with nextPageToken', async () => {
  let n = 0;
  fetchMock = mockFetch((call) => {
    n += 1;
    const size = call.json().maxResults;
    return { json: { issues: Array.from({ length: size }, (_, i) => issue(`WEB-${n * 100 + i}`)), nextPageToken: `t${n}`, isLast: false } };
  });

  const issues = await actions.searchIssues({ ...conn, jql: 'project = WEB', maxResults: 120 });

  const [first, second] = fetchMock.calls;
  assert.equal(first.url.href, 'https://acme.atlassian.net/rest/api/3/search/jql');
  assert.equal(first.headers.authorization, 'Basic YW5hOnRvaw==');
  assert.equal(first.json().jql, 'project = WEB');
  assert.equal(first.json().maxResults, 100);
  assert.equal(second.json().nextPageToken, 't1');
  assert.equal(second.json().maxResults, 20);
  assert.equal(issues.length, 120);
  assert.equal(issues[0].url, 'https://acme.atlassian.net/browse/WEB-100');
  assert.equal(issues[0].description, 'Hi');
});

test('createIssue converts Markdown, finds the assignee by email, then reads the issue', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname === '/rest/api/3/user/search') return { json: [{ accountId: 'acc-9', emailAddress: 'Bo@x.test' }] };
    if (call.method === 'POST') return { status: 201, json: { key: 'WEB-7' } };
    return { json: issue('WEB-7') };
  });

  const result = await actions.createIssue({
    ...conn,
    auth: 'Basic YW5hOnRvaw==',
    project: 'web',
    issueType: 'Bug',
    summary: 'Broken',
    description: '**Steps**',
    assignee: 'bo@x.test',
    labels: 'needs triage, web',
    fields: '{"customfield_10016": 5}',
  });

  const post = fetchMock.calls.find((c) => c.method === 'POST');
  const { fields } = post.json();
  assert.deepEqual(fields.project, { key: 'WEB' });
  assert.deepEqual(fields.issuetype, { name: 'Bug' });
  assert.deepEqual(fields.assignee, { accountId: 'acc-9' });
  assert.deepEqual(fields.labels, ['needs-triage', 'web']);
  assert.equal(fields.customfield_10016, 5);
  assert.equal(fields.description.content[0].content[0].marks[0].type, 'strong');
  assert.equal(post.headers.authorization, 'Basic YW5hOnRvaw==');
  assert.equal(result.key, 'WEB-7');
});

test('transitionIssue matches the target status name and lists options otherwise', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/transitions') && call.method === 'GET') {
      return { json: { transitions: [{ id: '11', name: 'Start', to: { name: 'In Progress' } }, { id: '31', name: 'Finish', to: { name: 'Done' } }] } };
    }
    if (call.method === 'POST') return { status: 204 };
    return { json: issue('WEB-1', { status: { name: 'Done' } }) };
  });

  const result = await actions.transitionIssue({ ...conn, issue: 'https://acme.atlassian.net/browse/WEB-1', status: 'done', comment: 'Shipped' });
  const post = fetchMock.calls.find((c) => c.method === 'POST');
  assert.equal(post.url.pathname, '/rest/api/3/issue/WEB-1/transitions');
  assert.deepEqual(post.json().transition, { id: '31' });
  assert.equal(post.json().update.comment[0].add.body.type, 'doc');
  assert.equal(result.status, 'Done');

  await assert.rejects(
    actions.transitionIssue({ ...conn, issue: 'WEB-1', status: 'Blocked' }),
    /can't move to "Blocked".*options: Start \(→ In Progress\), Finish \(→ Done\)/
  );
});

test('updateIssue adds labels without replacing and refuses an empty update', async () => {
  fetchMock = mockFetch((call) => (call.method === 'PUT' ? { status: 204 } : { json: issue('WEB-2') }));
  await actions.updateIssue({ ...conn, issue: 'WEB-2', addLabels: 'customer', priority: 'High' });
  const put = fetchMock.calls[0];
  assert.equal(put.url.searchParams.get('notifyUsers'), 'false');
  assert.deepEqual(put.json(), { fields: { priority: { name: 'High' } }, update: { labels: [{ add: 'customer' }] } });
  await assert.rejects(actions.updateIssue({ ...conn, issue: 'WEB-2' }), /nothing to change/);
});

test('assignIssue can unassign', async () => {
  fetchMock = mockFetch((call) => (call.method === 'PUT' ? { status: 204 } : { json: issue('WEB-3', { assignee: null }) }));
  const result = await actions.assignIssue({ ...conn, issue: 'WEB-3', assignee: 'unassigned' });
  assert.deepEqual(fetchMock.calls[0].json(), { accountId: null });
  assert.equal(result.assignee, null);
});

test('Jira errors join errorMessages and field errors', async () => {
  fetchMock = mockFetch(() => ({ status: 400, json: { errorMessages: ['Bad request'], errors: { summary: 'You must specify a summary.' } } }));
  await assert.rejects(
    actions.createIssue({ ...conn, project: 'WEB', summary: 'x' }),
    /Jira API error: 400 .*Bad request; summary: You must specify a summary\./
  );
});
