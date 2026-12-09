/**
 * Jira plugin — search issues with JQL, read, create, update, transition,
 * assign, comment on and delete issues, via the Jira Cloud REST API v3.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/jira. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: Basic auth with your Atlassian email and an API token. Create the
 * token at https://id.atlassian.com/manage-profile/security/api-tokens. A
 * workflow builds the header value with the built-in `api.basicAuth` step:
 *
 *   - group: api
 *     name: basicAuth
 *     params:
 *       username: '{{ _env.JIRA_EMAIL }}'
 *       password: '{{ _env.JIRA_API_TOKEN }}'
 *     destination: jiraAuth
 *
 * and passes `auth: '{{ jiraAuth }}'` (with or without "Basic ") and
 * `siteUrl: '{{ _env.JIRA_SITE_URL }}'` (https://your-site.atlassian.net)
 * to every action.
 *
 * Text: descriptions and comments are Atlassian Document Format (JSON) in
 * the API. This plugin takes Markdown (headings, **bold**, _italic_, `code`,
 * links, lists, code blocks, quotes) and converts it, and returns them as
 * Markdown-like text.
 *
 * Issues: `issue` takes a key (PROJ-12), an ID, or the issue's link.
 * People: assignee params take an email or an Atlassian account ID.
 *
 * Usage in a task YAML: see plugins/jira/examples/jira-demo.yml
 */

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`jira.${actionName}: "${name}" param is required`);
  }
  return value;
}

// fields is structural — a literal JSON object typed in the builder's
// textarea arrives as a string and needs parsing; a value resolved from a
// {= name =} reference is already an object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `jira.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

// Lists (labels) come as an array from a {= name =} reference, a JSON array
// typed in a textarea, or a comma/newline-separated string.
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

function siteOf(params, actionName) {
  const site = String(requireParam(params, 'siteUrl', actionName)).trim();
  const match = /^(?:https?:\/\/)?([^/]+)/.exec(site);
  if (!match) throw new Error(`jira.${actionName}: "siteUrl" must look like https://your-site.atlassian.net`);
  return `https://${match[1]}`;
}

function connection(params, actionName) {
  const auth = String(requireParam(params, 'auth', actionName)).trim();
  return { site: siteOf(params, actionName), authorization: /^Basic\s/i.test(auth) ? auth : `Basic ${auth}` };
}

async function jiraFetch(conn, path, init = {}) {
  const response = await fetch(`${conn.site}/rest/api/3${path}`, {
    ...init,
    headers: {
      Authorization: conn.authorization,
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      const data = JSON.parse(body);
      // Jira puts general messages in errorMessages and per-field ones in errors.
      const parts = [...(data.errorMessages ?? []), ...Object.entries(data.errors ?? {}).map(([field, msg]) => `${field}: ${msg}`)];
      if (parts.length) message = parts.join('; ');
    } catch {
      // not JSON — keep the raw body (Jira sends HTML for some auth failures)
      if (/<html/i.test(body)) message = 'check siteUrl and the email/API token';
    }
    throw new Error(`Jira API error: ${response.status} ${response.statusText} - ${message}`);
  }
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

// "PROJ-12", "12345", or ".../browse/PROJ-12" / "...?selectedIssue=PROJ-12".
function issueKeyOf(value) {
  const text = String(value).trim();
  return /(?:browse\/|selectedIssue=)([A-Z][A-Z0-9_]+-\d+)/i.exec(text)?.[1] ?? text;
}

// ---------------------------------------------------------------------------
// Markdown ↔ Atlassian Document Format
// ---------------------------------------------------------------------------

// Inline Markdown → ADF text nodes with marks.
function inlineNodes(text) {
  const nodes = [];
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\s][^*]*\*)|(_[^_\s][^_]*_)|(~~[^~]+~~)|(\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(text))) {
    if (match.index > last) nodes.push({ type: 'text', text: text.slice(last, match.index) });
    const token = match[0];
    if (match[1]) nodes.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'code' }] });
    else if (match[2] || match[3]) nodes.push({ type: 'text', text: token.slice(2, -2), marks: [{ type: 'strong' }] });
    else if (match[4] || match[5]) nodes.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'em' }] });
    else if (match[6]) nodes.push({ type: 'text', text: token.slice(2, -2), marks: [{ type: 'strike' }] });
    else {
      const [, label, href] = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      nodes.push({ type: 'text', text: label, marks: [{ type: 'link', attrs: { href } }] });
    }
    last = match.index + token.length;
  }
  if (last < text.length) nodes.push({ type: 'text', text: text.slice(last) });
  return nodes.filter((n) => n.text);
}

function paragraph(text) {
  const content = inlineNodes(text);
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
}

/** Markdown → an ADF document. */
export function markdownToAdf(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const content = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^```(\w*)\s*$/.exec(line);
    if (fence) {
      const code = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++]);
      i++;
      content.push({
        type: 'codeBlock',
        ...(fence[1] ? { attrs: { language: fence[1] } } : {}),
        content: code.length ? [{ type: 'text', text: code.join('\n') }] : [],
      });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      content.push({ type: 'heading', attrs: { level: heading[1].length }, content: inlineNodes(heading[2]) });
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      content.push({ type: 'rule' });
      i++;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quoted = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) quoted.push(lines[i++].replace(/^>\s?/, ''));
      content.push({ type: 'blockquote', content: markdownToAdf(quoted.join('\n')).content });
      continue;
    }
    const listItem = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
    if (listItem.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      while (i < lines.length && listItem.test(lines[i]) && /^\s*\d/.test(lines[i]) === ordered) {
        const text = listItem.exec(lines[i])[2].replace(/^\[[ xX]\]\s*/, (box) => (/x/i.test(box) ? '☑ ' : '☐ '));
        items.push({ type: 'listItem', content: [paragraph(text)] });
        i++;
      }
      content.push({ type: ordered ? 'orderedList' : 'bulletList', content: items });
      continue;
    }
    // A paragraph runs until a blank line or another block starts.
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(```|#{1,6}\s|>|\s*([-*+]|\d+[.)])\s)/.test(lines[i]) &&
      !/^(-{3,}|\*{3,})\s*$/.test(lines[i])
    ) {
      para.push(lines[i++].trim());
    }
    const nodes = [];
    para.forEach((text, n) => {
      if (n > 0) nodes.push({ type: 'hardBreak' });
      nodes.push(...inlineNodes(text));
    });
    content.push(nodes.length ? { type: 'paragraph', content: nodes } : { type: 'paragraph' });
  }
  return { type: 'doc', version: 1, content };
}

function inlineToMarkdown(nodes = []) {
  return nodes
    .map((node) => {
      if (node.type === 'hardBreak') return '\n';
      if (node.type === 'mention') return node.attrs?.text ?? '@someone';
      if (node.type === 'emoji') return node.attrs?.text ?? node.attrs?.shortName ?? '';
      if (node.type === 'inlineCard') return node.attrs?.url ?? '';
      if (node.type !== 'text') return node.content ? inlineToMarkdown(node.content) : '';
      let text = node.text ?? '';
      for (const mark of node.marks ?? []) {
        if (mark.type === 'strong') text = `**${text}**`;
        else if (mark.type === 'em') text = `_${text}_`;
        else if (mark.type === 'code') text = `\`${text}\``;
        else if (mark.type === 'strike') text = `~~${text}~~`;
        else if (mark.type === 'link') text = `[${text}](${mark.attrs?.href})`;
      }
      return text;
    })
    .join('');
}

/** An ADF document → Markdown-like text. */
export function adfToMarkdown(doc) {
  if (!doc) return '';
  if (typeof doc === 'string') return doc;
  const block = (node, indent = '') => {
    switch (node.type) {
      case 'paragraph':
        return inlineToMarkdown(node.content);
      case 'heading':
        return `${'#'.repeat(node.attrs?.level ?? 1)} ${inlineToMarkdown(node.content)}`;
      case 'bulletList':
      case 'orderedList':
        return (node.content ?? [])
          .map((item, n) => {
            const marker = node.type === 'orderedList' ? `${n + 1}.` : '-';
            const [first, ...rest] = (item.content ?? []).map((c) => block(c, `${indent}  `));
            return [`${indent}${marker} ${first ?? ''}`, ...rest].join('\n');
          })
          .join('\n');
      case 'codeBlock':
        return `\`\`\`${node.attrs?.language ?? ''}\n${inlineToMarkdown(node.content)}\n\`\`\``;
      case 'blockquote':
        return (node.content ?? []).map((c) => block(c)).join('\n\n').replace(/^/gm, '> ');
      case 'rule':
        return '---';
      case 'table':
        return (node.content ?? [])
          .map((row) => `| ${(row.content ?? []).map((cell) => (cell.content ?? []).map((c) => block(c)).join(' ')).join(' | ')} |`)
          .join('\n');
      default:
        return node.content ? node.content.map((c) => block(c, indent)).join('\n\n') : inlineToMarkdown([node]);
    }
  };
  return (doc.content ?? []).map((n) => block(n)).join('\n\n');
}

// ---------------------------------------------------------------------------

const ISSUE_FIELDS = 'summary,status,issuetype,priority,assignee,reporter,labels,created,updated,duedate,description,project,parent,resolution';

function simplifyIssue(issue, site) {
  const f = issue.fields ?? {};
  return {
    key: issue.key,
    id: issue.id,
    summary: f.summary ?? '',
    status: f.status?.name ?? null,
    statusCategory: f.status?.statusCategory?.name ?? null,
    issueType: f.issuetype?.name ?? null,
    priority: f.priority?.name ?? null,
    assignee: f.assignee?.displayName ?? null,
    assigneeId: f.assignee?.accountId ?? null,
    reporter: f.reporter?.displayName ?? null,
    labels: f.labels ?? [],
    project: f.project?.key ?? null,
    parent: f.parent?.key ?? null,
    resolution: f.resolution?.name ?? null,
    dueDate: f.duedate ?? null,
    created: f.created ?? null,
    updated: f.updated ?? null,
    description: adfToMarkdown(f.description),
    url: `${site}/browse/${issue.key}`,
  };
}

// An email, an account ID, or "unassigned"/"none" → { accountId } or null.
async function accountOf(conn, value, actionName) {
  const text = String(value).trim();
  if (/^(unassigned|none|-)$/i.test(text)) return null;
  if (!text.includes('@')) return { accountId: text };
  const users = await jiraFetch(conn, `/user/search?query=${encodeURIComponent(text)}`);
  const user = users.find((u) => u.emailAddress?.toLowerCase() === text.toLowerCase()) ?? (users.length === 1 ? users[0] : null);
  if (!user) throw new Error(`jira.${actionName}: no Jira user found for ${text}`);
  return { accountId: user.accountId };
}

// The fields shared by create and update, from the plain params.
async function issueFields(conn, params, actionName) {
  const fields = {};
  if (params?.summary) fields.summary = String(params.summary);
  if (params?.description) fields.description = markdownToAdf(params.description);
  if (params?.labels !== undefined && params?.labels !== '') fields.labels = parseList(params.labels).map((l) => l.replace(/\s+/g, '-'));
  if (params?.priority) fields.priority = { name: String(params.priority) };
  if (params?.dueDate) fields.duedate = String(params.dueDate).slice(0, 10);
  if (params?.parent) fields.parent = { key: issueKeyOf(params.parent) };
  if (params?.assignee) fields.assignee = await accountOf(conn, params.assignee, actionName);
  // Anything else (custom fields, components) in Jira's own format.
  Object.assign(fields, parseJsonParam(params?.fields, 'fields', actionName) ?? {});
  return fields;
}

const CONNECTION_PARAMS = [
  { name: 'siteUrl', type: 'string', label: 'Site', description: 'Your Jira site, e.g. {{ _env.JIRA_SITE_URL }} (https://your-site.atlassian.net).', required: true },
  {
    name: 'auth',
    type: 'string',
    label: 'Auth',
    description: 'Basic auth from api.basicAuth with your email and API token, e.g. {{ jiraAuth }}.',
    required: true,
  },
];

const ISSUE_PARAM = { name: 'issue', type: 'string', label: 'Issue', description: 'Issue key (PROJ-12), ID or link, e.g. {{ issue.key }}.', required: true };

const FIELD_PARAMS = [
  { name: 'description', type: 'string', component: 'textarea', label: 'Description', description: 'Markdown.' },
  { name: 'assignee', type: 'string', label: 'Assignee', description: 'Email or account ID.' },
  { name: 'labels', type: 'variable', component: 'textarea', label: 'Labels', description: 'Comma-separated or a list. Spaces become dashes.' },
  { name: 'priority', type: 'string', label: 'Priority', description: 'e.g. Highest, High, Medium, Low, Lowest.' },
  { name: 'dueDate', type: 'string', label: 'Due date', description: 'YYYY-MM-DD.' },
  { name: 'parent', type: 'string', label: 'Parent', description: 'Parent issue key, for a sub-task or an issue under an epic.' },
  {
    name: 'fields',
    type: 'variable',
    component: 'textarea',
    label: 'Other fields',
    description: 'More fields in Jira\'s format, e.g. { "customfield_10016": 5, "components": [{ "name": "Web" }] }.',
  },
];

export default {
  group: 'jira',
  name: 'Jira',
  description: 'Searches Jira issues with JQL, and reads, creates, updates, transitions, assigns, comments on and deletes issues.',
  author: 'Tipeline',
  version: '1.0.1',
  image: 'image.png',

  actions: {
    async searchIssues(params) {
      const conn = connection(params, 'searchIssues');
      const jql = String(requireParam(params, 'jql', 'searchIssues'));
      const max = Math.min(Math.max(Number(params?.maxResults) || 50, 1), 5000);

      // The enhanced search pages with nextPageToken, not startAt.
      const issues = [];
      let nextPageToken;
      do {
        const page = await jiraFetch(conn, '/search/jql', {
          method: 'POST',
          body: JSON.stringify({
            jql,
            maxResults: Math.min(max - issues.length, 100),
            fields: ISSUE_FIELDS.split(','),
            ...(nextPageToken ? { nextPageToken } : {}),
          }),
        });
        issues.push(...(page.issues ?? []));
        nextPageToken = page.isLast ? undefined : page.nextPageToken;
      } while (nextPageToken && issues.length < max);
      return issues.slice(0, max).map((i) => simplifyIssue(i, conn.site));
    },

    async getIssue(params) {
      const conn = connection(params, 'getIssue');
      const key = issueKeyOf(requireParam(params, 'issue', 'getIssue'));
      const issue = await jiraFetch(conn, `/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS},comment`);
      const result = simplifyIssue(issue, conn.site);
      if (isTrue(params?.includeComments)) {
        result.comments = (issue.fields?.comment?.comments ?? []).map((c) => ({
          id: c.id,
          author: c.author?.displayName ?? null,
          body: adfToMarkdown(c.body),
          created: c.created,
        }));
      }
      return result;
    },

    async createIssue(params) {
      const conn = connection(params, 'createIssue');
      const project = String(requireParam(params, 'project', 'createIssue')).trim();
      requireParam(params, 'summary', 'createIssue');
      const fields = {
        project: /^\d+$/.test(project) ? { id: project } : { key: project.toUpperCase() },
        issuetype: { name: String(params?.issueType || 'Task') },
        ...(await issueFields(conn, params, 'createIssue')),
      };
      const created = await jiraFetch(conn, '/issue', { method: 'POST', body: JSON.stringify({ fields }) });
      const issue = await jiraFetch(conn, `/issue/${created.key}?fields=${ISSUE_FIELDS}`);
      return simplifyIssue(issue, conn.site);
    },

    async updateIssue(params) {
      const conn = connection(params, 'updateIssue');
      const key = issueKeyOf(requireParam(params, 'issue', 'updateIssue'));
      const fields = await issueFields(conn, params, 'updateIssue');
      const addLabels = parseList(params?.addLabels);
      if (!Object.keys(fields).length && !addLabels.length) {
        throw new Error('jira.updateIssue: nothing to change — pass a summary, description, labels, priority, assignee or other fields');
      }
      await jiraFetch(conn, `/issue/${encodeURIComponent(key)}?notifyUsers=${isTrue(params?.notify) ? 'true' : 'false'}`, {
        method: 'PUT',
        body: JSON.stringify({
          fields,
          ...(addLabels.length ? { update: { labels: addLabels.map((l) => ({ add: l.replace(/\s+/g, '-') })) } } : {}),
        }),
      });
      return simplifyIssue(await jiraFetch(conn, `/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS}`), conn.site);
    },

    // Moves an issue to a status by the transition's name or its target
    // status's name ("Done", "In Progress").
    async transitionIssue(params) {
      const conn = connection(params, 'transitionIssue');
      const key = issueKeyOf(requireParam(params, 'issue', 'transitionIssue'));
      const wanted = String(requireParam(params, 'status', 'transitionIssue')).trim().toLowerCase();
      const { transitions } = await jiraFetch(conn, `/issue/${encodeURIComponent(key)}/transitions`);
      const transition =
        transitions.find((t) => t.to?.name?.toLowerCase() === wanted) ??
        transitions.find((t) => t.name.toLowerCase() === wanted) ??
        transitions.find((t) => t.id === wanted);
      if (!transition) {
        const options = transitions.map((t) => (t.to?.name && t.to.name !== t.name ? `${t.name} (→ ${t.to.name})` : t.name));
        throw new Error(`jira.transitionIssue: ${key} can't move to "${params.status}" from where it is (options: ${options.join(', ')})`);
      }
      await jiraFetch(conn, `/issue/${encodeURIComponent(key)}/transitions`, {
        method: 'POST',
        body: JSON.stringify({
          transition: { id: transition.id },
          ...(params?.comment ? { update: { comment: [{ add: { body: markdownToAdf(params.comment) } }] } } : {}),
        }),
      });
      return simplifyIssue(await jiraFetch(conn, `/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS}`), conn.site);
    },

    async addComment(params) {
      const conn = connection(params, 'addComment');
      const key = issueKeyOf(requireParam(params, 'issue', 'addComment'));
      const body = requireParam(params, 'body', 'addComment');
      const comment = await jiraFetch(conn, `/issue/${encodeURIComponent(key)}/comment`, {
        method: 'POST',
        body: JSON.stringify({ body: markdownToAdf(body) }),
      });
      return { id: comment.id, issue: key, author: comment.author?.displayName ?? null, body: adfToMarkdown(comment.body), created: comment.created };
    },

    async assignIssue(params) {
      const conn = connection(params, 'assignIssue');
      const key = issueKeyOf(requireParam(params, 'issue', 'assignIssue'));
      const account = await accountOf(conn, requireParam(params, 'assignee', 'assignIssue'), 'assignIssue');
      await jiraFetch(conn, `/issue/${encodeURIComponent(key)}/assignee`, {
        method: 'PUT',
        body: JSON.stringify({ accountId: account?.accountId ?? null }),
      });
      return simplifyIssue(await jiraFetch(conn, `/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS}`), conn.site);
    },

    // Jira has no trash for issues: this is permanent, hence its own action.
    async deleteIssue(params) {
      const conn = connection(params, 'deleteIssue');
      const key = issueKeyOf(requireParam(params, 'issue', 'deleteIssue'));
      await jiraFetch(conn, `/issue/${encodeURIComponent(key)}?deleteSubtasks=${isTrue(params?.deleteSubtasks) ? 'true' : 'false'}`, {
        method: 'DELETE',
      });
      return { deleted: true, key };
    },
  },

  params: {
    searchIssues: [
      ...CONNECTION_PARAMS,
      {
        name: 'jql',
        type: 'string',
        component: 'textarea',
        label: 'JQL',
        description: 'e.g. project = WEB AND status != Done ORDER BY created DESC, or assignee = currentUser() AND resolution = Unresolved.',
        required: true,
      },
      { name: 'maxResults', type: 'number', label: 'Max issues', default: 50, min: 1, max: 5000 },
    ],
    getIssue: [...CONNECTION_PARAMS, ISSUE_PARAM, { name: 'includeComments', type: 'boolean', label: 'Include comments', default: false }],
    createIssue: [
      ...CONNECTION_PARAMS,
      { name: 'project', type: 'string', label: 'Project', description: 'Project key, e.g. WEB.', required: true },
      { name: 'summary', type: 'string', label: 'Summary', required: true },
      { name: 'issueType', type: 'string', label: 'Type', description: 'e.g. Task (default), Bug, Story, Epic, Subtask.', default: 'Task' },
      ...FIELD_PARAMS,
    ],
    updateIssue: [
      ...CONNECTION_PARAMS,
      ISSUE_PARAM,
      { name: 'summary', type: 'string', label: 'Summary', description: 'Empty = unchanged.' },
      ...FIELD_PARAMS.map((p) => ({ ...p, description: `${p.description} Empty = unchanged.` })),
      { name: 'addLabels', type: 'variable', component: 'textarea', label: 'Add labels', description: 'Adds these and keeps the others.' },
      { name: 'notify', type: 'boolean', label: 'Notify watchers', default: false },
    ],
    transitionIssue: [
      ...CONNECTION_PARAMS,
      ISSUE_PARAM,
      { name: 'status', type: 'string', label: 'Move to', description: 'Status or transition name, e.g. In Progress, Done.', required: true },
      { name: 'comment', type: 'string', component: 'textarea', label: 'Comment', description: 'Optional comment to add with it (Markdown).' },
    ],
    addComment: [...CONNECTION_PARAMS, ISSUE_PARAM, { name: 'body', type: 'string', component: 'textarea', label: 'Comment', description: 'Markdown.', required: true }],
    assignIssue: [
      ...CONNECTION_PARAMS,
      ISSUE_PARAM,
      { name: 'assignee', type: 'string', label: 'Assignee', description: 'Email or account ID, or "unassigned".', required: true },
    ],
    deleteIssue: [
      ...CONNECTION_PARAMS,
      ISSUE_PARAM,
      { name: 'deleteSubtasks', type: 'boolean', label: 'Also delete sub-tasks', description: 'Needed when the issue has sub-tasks.', default: false },
    ],
  },

  returns: {
    searchIssues: 'array',
    getIssue: 'object',
    createIssue: 'object',
    updateIssue: 'object',
    transitionIssue: 'object',
    addComment: 'object',
    assignIssue: 'object',
    deleteIssue: 'object',
  },

  docs: {
    searchIssues: {
      description: 'Finds issues with JQL. Returns key, summary, status, type, priority, assignee, labels, dates, description and url.',
      example:
        "- group: jira\n  name: searchIssues\n  params:\n    siteUrl: '{{ _env.JIRA_SITE_URL }}'\n    auth: '{{ jiraAuth }}'\n    jql: 'project = WEB AND statusCategory != Done ORDER BY priority DESC'\n  destination: issues",
    },
    getIssue: {
      description: 'Returns one issue (description as Markdown), optionally with its comments.',
      example:
        "- group: jira\n  name: getIssue\n  params:\n    siteUrl: '{{ _env.JIRA_SITE_URL }}'\n    auth: '{{ jiraAuth }}'\n    issue: WEB-12\n    includeComments: true\n  destination: issue",
    },
    createIssue: {
      description: 'Creates an issue with a Markdown description, assignee by email, labels and priority. Returns it with key and url.',
      example:
        "- group: jira\n  name: createIssue\n  params:\n    siteUrl: '{{ _env.JIRA_SITE_URL }}'\n    auth: '{{ jiraAuth }}'\n    project: WEB\n    issueType: Bug\n    summary: 'Checkout fails on Safari'\n    description: \"Steps:\\n1. Add to cart\\n2. Pay\"\n    labels: checkout\n  destination: issue",
    },
    updateIssue: {
      description: 'Changes an issue\'s summary, description, labels, priority, assignee, due date or other fields.',
      example:
        "- group: jira\n  name: updateIssue\n  params:\n    siteUrl: '{{ _env.JIRA_SITE_URL }}'\n    auth: '{{ jiraAuth }}'\n    issue: '{{ issue.key }}'\n    priority: High\n    addLabels: customer",
    },
    transitionIssue: {
      description: 'Moves an issue to another status (e.g. In Progress, Done), optionally with a comment.',
      example:
        "- group: jira\n  name: transitionIssue\n  params:\n    siteUrl: '{{ _env.JIRA_SITE_URL }}'\n    auth: '{{ jiraAuth }}'\n    issue: '{{ issue.key }}'\n    status: Done",
    },
    addComment: {
      description: 'Comments on an issue (Markdown).',
      example:
        "- group: jira\n  name: addComment\n  params:\n    siteUrl: '{{ _env.JIRA_SITE_URL }}'\n    auth: '{{ jiraAuth }}'\n    issue: '{{ issue.key }}'\n    body: 'Deployed in **v1.4**.'",
    },
    assignIssue: {
      description: 'Assigns an issue to someone by email or account ID, or unassigns it.',
      example:
        "- group: jira\n  name: assignIssue\n  params:\n    siteUrl: '{{ _env.JIRA_SITE_URL }}'\n    auth: '{{ jiraAuth }}'\n    issue: '{{ issue.key }}'\n    assignee: ana@example.com",
    },
    deleteIssue: {
      description: 'Deletes an issue permanently (Jira has no trash). Needs the Delete issues permission.',
      example:
        "- group: jira\n  name: deleteIssue\n  params:\n    siteUrl: '{{ _env.JIRA_SITE_URL }}'\n    auth: '{{ jiraAuth }}'\n    issue: '{{ issue.key }}'",
    },
  },
};
