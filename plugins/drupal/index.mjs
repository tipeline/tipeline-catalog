/**
 * Drupal plugin — create, read, update and delete content (nodes) through
 * Drupal's core JSON:API module, plus a generic authorized "API Call" action.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder to
 * ~/.tipeline/plugins/drupal. No npm dependencies.
 *
 * Requirements on the Drupal site: the core JSON:API module must be enabled
 * (admin/modules), plus whatever module provides your auth scheme.
 *
 * Auth: every action takes a plain `auth` string and sends it as the
 * Authorization header verbatim, scheme included, so switching auth methods is
 * a workflow change, not a plugin change:
 *
 *   - HTTP Basic Auth (core `basic_auth` module). Build the value with the
 *     built-in `api.basicAuth` action, which base64-encodes "user:password":
 *
 *       - group: api
 *         name: basicAuth
 *         params:
 *           username: '{{ _env.DRUPAL_USER }}'
 *           password: '{{ _env.DRUPAL_PASS }}'
 *         destination: drupalAuth
 *       # then on every drupal.* action:
 *       #   auth: 'Basic {{ drupalAuth }}'
 *
 *   - OAuth2 (e.g. the `simple_oauth` contrib module): get a token with
 *     `api.auth` and pass 'Bearer {{ token.access_token }}'.
 *
 * Finding a node: JSON:API only addresses a node by UUID under its content
 * type (/jsonapi/node/{type}/{uuid}). The get/update/delete actions take a
 * `node` param that also accepts the node ID (nid), a /node/42 link, a path
 * alias, or a JSON:API link, and work out the UUID; `contentType` is optional
 * there, and when it's left out the plugin finds it (a few extra requests).
 *
 * Content shape: `attributes`/`relationships` follow Drupal's JSON:API
 * envelope (e.g. attributes: { title, body: { value, format } }); see
 * https://www.drupal.org/docs/core-modules-and-themes/core-modules/jsonapi-module
 *
 * Errors: a Drupal API error (or no answer from the site) fails the step. With
 * `returnErrors` on, the action returns { error, status } instead, so a workflow
 * that saves many nodes can note which ones Drupal refused and why, and carry
 * on (`onError: continue` would lose the message). Wrong params still fail.
 *
 * Usage in a task YAML: see plugins/drupal/examples/drupal-demo.yml
 */

import { STATUS_CODES } from 'node:http';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`drupal.${actionName}: "${name}" param is required`);
  }
  return value;
}

// Booleans can arrive as 'true'/'false' strings from a template.
function isTrue(value) {
  return value === true || value === 'true';
}

// An error about the site (an HTTP error, no answer, no such node or content
// type) rather than about the params: what returnErrors returns instead of throwing.
function siteError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// Runs an action; with returnErrors on, a site error comes back as
// { error, status } (status 0 when the site didn't answer) instead of failing.
async function returningErrors(params, run) {
  try {
    return await run();
  } catch (error) {
    if (!isTrue(params?.returnErrors) || error.status === undefined) throw error;
    return { error: error.message, status: error.status };
  }
}

// attributes/relationships/headers are objects. Typed into the builder's
// textarea they arrive as a JSON string; from a {= name =} reference they
// arrive as an object and pass through unchanged.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `drupal.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing object variable`
    );
  }
}

// "a/b///" → "a/b". A loop, not /\/+$/, which is slow on long runs of slashes.
function trimTrailingSlashes(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end--;
  return text.slice(0, end);
}

function siteRoot(baseUrl) {
  return trimTrailingSlashes(String(baseUrl).trim());
}

// The provider's message from a JSON:API error document, or the raw body.
function errorMessage(body) {
  if (!body.trim()) return '(empty response)';
  try {
    const error = JSON.parse(body).errors?.[0];
    if (error) return error.detail || error.title || body;
  } catch {
    // not JSON — keep the raw body
  }
  return body;
}

async function drupalFetch(baseUrl, auth, pathAndQuery, init = {}) {
  const url = `${siteRoot(baseUrl)}${pathAndQuery}`;
  const method = (init.method ?? 'GET').toUpperCase();
  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        Authorization: auth,
        Accept: 'application/vnd.api+json',
        ...init.headers,
      },
    });
  } catch (error) {
    // No answer at all: DNS, refused connection, certificate, timeout.
    const reason = error.cause?.message || error.message;
    throw siteError(`Drupal API error: no answer from the site - ${reason} (${method} ${url})`, 0);
  }

  if (!response.ok) {
    const message = errorMessage(await response.text());
    // HTTP/2 responses have no status text; use the standard name instead.
    const statusText = response.statusText || STATUS_CODES[response.status] || '';
    // The URL is in the message so a 404 says which path didn't exist.
    throw siteError(
      `Drupal API error: ${response.status} ${statusText} - ${message} (${method} ${url})`,
      response.status
    );
  }

  return response;
}

/**
 * Reads what the user passed as "node": a UUID, a node ID, or a link on the
 * site. Returns { uuid } | { nid } | { bundle, uuid } | { url } (a path alias,
 * resolved later through the alias API or the page).
 */
function parseNodeRef(value, baseUrl, actionName) {
  const text = String(value).trim();
  if (UUID_RE.test(text)) return { uuid: text };
  if (/^\d+$/.test(text)) return { nid: text };

  let url;
  try {
    // A path is relative to the site root, which may include a subfolder.
    url = new URL(text.startsWith('/') ? `${siteRoot(baseUrl)}${text}` : text);
  } catch {
    url = undefined;
  }
  if (!url || !/^https?:$/.test(url.protocol)) {
    throw new Error(
      `drupal.${actionName}: "node" must be a node ID (e.g. 42), a UUID, or the node's URL on the site`
    );
  }
  // Never send the site's credentials to another host.
  if (url.origin !== new URL(siteRoot(baseUrl)).origin) {
    throw new Error(
      `drupal.${actionName}: the node URL "${text}" is not on the site in "baseUrl" (${siteRoot(baseUrl)})`
    );
  }

  const jsonApi = url.pathname.match(/\/node\/([^/]+)\/([^/]+)\/?$/);
  if (jsonApi && UUID_RE.test(jsonApi[2])) return { bundle: jsonApi[1], uuid: jsonApi[2] };
  const canonical = url.pathname.match(/\/node\/(\d+)(?:\/|$)/);
  if (canonical) return { nid: canonical[1] };
  return { url };
}

// The node types JSON:API exposes, read from the /jsonapi index
// (links keyed "node--article", "node--page", …).
async function nodeBundles(baseUrl, auth, actionName) {
  let index;
  try {
    index = await (await drupalFetch(baseUrl, auth, '/jsonapi')).json();
  } catch (error) {
    if (error.status === 404) {
      throw siteError(
        `drupal.${actionName}: no JSON:API at ${siteRoot(baseUrl)}/jsonapi. Check that "baseUrl" is the site root and that the JSON:API module is enabled.`,
        404
      );
    }
    throw error;
  }
  return Object.keys(index.links ?? {})
    .filter((key) => key.startsWith('node--'))
    .map((key) => key.slice('node--'.length));
}

// Node ID behind a path alias (/hotels/my-hotel), via core's path_alias
// resource. Its rows are only visible to accounts with "administer url
// aliases"; for anyone else the list comes back empty (or 403/404 when the
// resource is disabled), and the caller falls back to reading the page.
async function nidFromAliasApi(baseUrl, auth, url) {
  // Aliases are stored relative to the site root, without a subfolder.
  const rootPath = trimTrailingSlashes(new URL(siteRoot(baseUrl)).pathname);
  let alias = decodeURIComponent(url.pathname);
  if (rootPath && alias.startsWith(`${rootPath}/`)) alias = alias.slice(rootPath.length);
  alias = trimTrailingSlashes(alias) || '/';
  try {
    const response = await drupalFetch(
      baseUrl,
      auth,
      `/jsonapi/path_alias/path_alias?filter[alias]=${encodeURIComponent(alias)}`
    );
    const rows = (await response.json()).data ?? [];
    for (const row of rows) {
      const nid = String(row.attributes?.path ?? '').match(/^\/node\/(\d+)$/)?.[1];
      if (nid) return nid;
    }
  } catch {
    // not visible to this account — try the page
  }
  return undefined;
}

// Node ID read from the page itself, for when the alias API isn't available.
// Tried in order: <link rel="shortlink" href="…/node/42"> (core, but Metatag
// often removes it), the full-view <article data-history-node-id="42">
// (core node template), and a "page-node-42" class on <body> (many themes).
function nidFromHtml(html) {
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/\brel=["']?shortlink\b/i.test(tag)) continue;
    const nid = tag.match(/\bhref=["']?[^"'\s>]*\/node\/(\d+)\b/i)?.[1];
    if (nid) return nid;
  }
  // Teasers on the same page carry data-history-node-id too; only the
  // full view mode is the page's own node.
  for (const tag of html.match(/<article\b[^>]*>/gi) ?? []) {
    if (!/node--view-mode-full\b/.test(tag)) continue;
    const nid = tag.match(/\bdata-history-node-id=["']?(\d+)/i)?.[1];
    if (nid) return nid;
  }
  const body = html.match(/<body\b[^>]*>/i)?.[0] ?? '';
  return body.match(/\bpage-node-(\d+)\b/)?.[1];
}

async function nidFromUrl(baseUrl, auth, url, actionName) {
  const fromApi = await nidFromAliasApi(baseUrl, auth, url);
  if (fromApi) return fromApi;

  let html = '';
  try {
    const response = await fetch(url.href, { headers: { Authorization: auth, Accept: 'text/html' } });
    if (response.ok) html = await response.text();
  } catch {
    // reported below
  }
  const fromPage = nidFromHtml(html);
  if (fromPage) return fromPage;

  throw siteError(
    `drupal.${actionName}: couldn't find the node behind ${url.href}: the path_alias API gave nothing for this account (it needs "administer url aliases") and the page shows no node ID. Pass its node ID or UUID instead.`,
    404
  );
}

// A wrong content type gives a bare 404 (there's no route for it). Say so,
// with the site's real machine names; otherwise leave the 404 as it is.
async function explainMissingBundle(params, contentType, actionName) {
  let bundles;
  try {
    bundles = await nodeBundles(params.baseUrl, params.auth, actionName);
  } catch {
    return;
  }
  if (!bundles.includes(contentType)) {
    throw siteError(
      `drupal.${actionName}: the site has no content type "${contentType}". Use its machine name: ${bundles.join(', ')}`,
      404
    );
  }
}

// Runs a request against a known content type, explaining a 404 caused by a
// wrong content type name.
async function withBundleCheck(params, contentType, actionName, request) {
  try {
    return await request();
  } catch (error) {
    if (error.status === 404) await explainMissingBundle(params, contentType, actionName);
    throw error;
  }
}

/**
 * Works out { bundle, uuid } for the "node" param, plus `data` and `included`
 * when finding it already fetched the node. Requests made:
 *   UUID + content type → none
 *   UUID alone          → the /jsonapi index, then one GET per content type until found
 *   node ID             → one filtered list per content type (just one if given)
 *   path alias          → the path_alias API (and the page if that gives nothing), then as for a node ID
 */
async function resolveNode(params, actionName, include = '') {
  const { baseUrl, auth } = params;
  const ref = parseNodeRef(requireParam(params, 'node', actionName), baseUrl, actionName);
  const contentType = params.contentType ? String(params.contentType).trim() : ref.bundle;

  if (ref.url) ref.nid = await nidFromUrl(baseUrl, auth, ref.url, actionName);

  if (ref.uuid && contentType) return { bundle: contentType, uuid: ref.uuid };

  const bundles = contentType ? [contentType] : await nodeBundles(baseUrl, auth, actionName);
  for (const bundle of bundles) {
    const query = [];
    if (ref.nid) query.push(`filter[drupal_internal__nid]=${ref.nid}`);
    if (include) query.push(`include=${encodeURIComponent(include)}`);
    const path = ref.nid ? `/jsonapi/node/${bundle}` : `/jsonapi/node/${bundle}/${ref.uuid}`;

    let body;
    try {
      const response = await drupalFetch(baseUrl, auth, `${path}${query.length ? `?${query.join('&')}` : ''}`);
      body = await response.json();
    } catch (error) {
      if (error.status !== 404) throw error;
      // Probing every content type: a 404 just means "not this one".
      if (!contentType) continue;
      await explainMissingBundle(params, contentType, actionName);
      throw error;
    }
    const data = ref.nid ? body.data?.[0] : body.data;
    if (data) return { bundle, uuid: data.id, data, included: body.included };
  }

  const what = ref.nid ? `node ID ${ref.nid}` : `UUID ${ref.uuid}`;
  const where = contentType
    ? `content type "${contentType}"`
    : `any content type (${bundles.join(', ') || 'none found'})`;
  throw siteError(`drupal.${actionName}: no node with ${what} in ${where}, or this account can't see it`, 404);
}

const BASE_URL_PARAM = {
  name: 'baseUrl',
  type: 'string',
  label: 'Base URL',
  description:
    "Site root, e.g. 'https://example.com' (with the subfolder if Drupal lives in one). Don't add /jsonapi; the plugin does.",
  required: true,
};

const AUTH_PARAM = {
  name: 'auth',
  type: 'string',
  label: 'Auth',
  description:
    "Full Authorization header value, scheme included. Basic Auth: 'Basic {{ drupalAuth }}' (build it with api.basicAuth). OAuth2: 'Bearer {{ token.access_token }}' (get it with api.auth). Sent as-is.",
  required: true,
};

const NODE_PARAM = {
  name: 'node',
  type: 'string',
  label: 'Node',
  description:
    "Node ID (42), UUID, or the node's URL on the site: /node/42, its path alias, or a JSON:API link.",
  required: true,
};

const RETURN_ERRORS_PARAM = {
  name: 'returnErrors',
  type: 'boolean',
  label: 'Return errors',
  description:
    "On: when Drupal refuses the request or the site doesn't answer, the step returns { error, status } (status 0 = no answer) instead of failing, so a loop can note it and carry on. Off: the step fails.",
  default: false,
};

const OPTIONAL_CONTENT_TYPE_PARAM = {
  name: 'contentType',
  type: 'string',
  label: 'Content Type',
  description:
    "Machine name, e.g. 'article' or 'page'. Optional: left empty, the plugin finds it (a few extra requests).",
};

const ACTIONS = {
  async createContent(params) {
    requireParam(params, 'baseUrl', 'createContent');
    const auth = requireParam(params, 'auth', 'createContent');
    const contentType = String(requireParam(params, 'contentType', 'createContent')).trim();
    const attributes = parseJsonParam(
      requireParam(params, 'attributes', 'createContent'),
      'attributes',
      'createContent'
    );
    const relationships = parseJsonParam(params?.relationships, 'relationships', 'createContent');

    const response = await withBundleCheck(params, contentType, 'createContent', () =>
      drupalFetch(params.baseUrl, auth, `/jsonapi/node/${contentType}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/vnd.api+json' },
        body: JSON.stringify({
          data: {
            type: `node--${contentType}`,
            attributes,
            ...(relationships ? { relationships } : {}),
          },
        }),
      })
    );

    return (await response.json()).data;
  },

  async getContent(params) {
    requireParam(params, 'baseUrl', 'getContent');
    requireParam(params, 'auth', 'getContent');
    const include = params?.include || '';

    // With "include", JSON:API sends the related entities (tags, media, …)
    // in a top-level "included" array next to "data"; it's added to the node
    // so the workflow gets them, not only their ids under relationships.
    const withIncluded = (data, included) => (include ? { ...data, included: included ?? [] } : data);

    const node = await resolveNode(params, 'getContent', include);
    if (node.data) return withIncluded(node.data, node.included);

    const query = include ? `?include=${encodeURIComponent(include)}` : '';
    const response = await withBundleCheck(params, node.bundle, 'getContent', () =>
      drupalFetch(params.baseUrl, params.auth, `/jsonapi/node/${node.bundle}/${node.uuid}${query}`)
    );
    const body = await response.json();
    return withIncluded(body.data, body.included);
  },

  async updateContent(params) {
    requireParam(params, 'baseUrl', 'updateContent');
    requireParam(params, 'auth', 'updateContent');
    requireParam(params, 'node', 'updateContent');
    const attributes = parseJsonParam(params?.attributes, 'attributes', 'updateContent');
    const relationships = parseJsonParam(params?.relationships, 'relationships', 'updateContent');

    if (!attributes && !relationships) {
      throw new Error(
        'drupal.updateContent: at least one of "attributes" or "relationships" is required'
      );
    }

    const node = await resolveNode(params, 'updateContent');
    const response = await withBundleCheck(params, node.bundle, 'updateContent', () =>
      drupalFetch(params.baseUrl, params.auth, `/jsonapi/node/${node.bundle}/${node.uuid}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/vnd.api+json' },
        body: JSON.stringify({
          data: {
            type: `node--${node.bundle}`,
            id: node.uuid,
            ...(attributes ? { attributes } : {}),
            ...(relationships ? { relationships } : {}),
          },
        }),
      })
    );

    return (await response.json()).data;
  },

  async deleteContent(params) {
    requireParam(params, 'baseUrl', 'deleteContent');
    requireParam(params, 'auth', 'deleteContent');

    const node = await resolveNode(params, 'deleteContent');
    await withBundleCheck(params, node.bundle, 'deleteContent', () =>
      drupalFetch(params.baseUrl, params.auth, `/jsonapi/node/${node.bundle}/${node.uuid}`, {
        method: 'DELETE',
      })
    );

    return { uuid: node.uuid, contentType: node.bundle, deleted: true };
  },

  async apiCall(params) {
    const baseUrl = requireParam(params, 'baseUrl', 'apiCall');
    const auth = requireParam(params, 'auth', 'apiCall');
    const path = requireParam(params, 'path', 'apiCall');
    const method = params?.method || 'GET';
    const headers = parseJsonParam(params?.headers, 'headers', 'apiCall');
    let body = params?.body;
    // An empty textarea submits '' rather than leaving the key out. The body
    // isn't parsed: a typed string is sent as-is, an object from a
    // {= name =} reference is JSON-stringified.
    const hasBody = body !== undefined && body !== '';
    if (hasBody && ['GET', 'HEAD'].includes(method.toUpperCase())) {
      throw new Error(`drupal.apiCall: "body" cannot be used with method "${method}" — GET/HEAD requests cannot carry a body.`);
    }
    if (hasBody && typeof body !== 'string') {
      body = JSON.stringify(body);
    }

    const response = await drupalFetch(baseUrl, auth, path, {
      method,
      ...(headers ? { headers } : {}),
      ...(hasBody ? { body } : {}),
    });

    const contentType = response.headers.get('content-type') || '';
    return contentType.includes('json') ? await response.json() : await response.text();
  },
};

export default {
  group: 'drupal',
  name: 'Drupal',
  description:
    'Creates, reads, updates, and deletes Drupal content via JSON:API, plus a generic authorized API call.',
  author: 'Tipeline',
  version: '1.1.0',
  image: 'image.png',

  // Every action, with returnErrors handled in one place.
  actions: Object.fromEntries(
    Object.entries(ACTIONS).map(([name, run]) => [name, (params, task) => returningErrors(params, () => run(params, task))])
  ),

  params: {
    createContent: [
      BASE_URL_PARAM,
      AUTH_PARAM,
      {
        name: 'contentType',
        type: 'string',
        label: 'Content Type',
        description: "Machine name of the content type, e.g. 'article' or 'page'.",
        required: true,
      },
      {
        name: 'attributes',
        type: 'variable',
        component: 'textarea',
        label: 'Attributes',
        description:
          "Field values object, e.g. { \"title\": \"...\", \"body\": { \"value\": \"...\", \"format\": \"basic_html\" } }. Type literal JSON, or a {= varName =} reference to an existing object variable.",
        required: true,
      },
      {
        name: 'relationships',
        type: 'variable',
        component: 'textarea',
        label: 'Relationships',
        description:
          'Optional JSON:API relationships object (e.g. field_tags). Type literal JSON, or a {= varName =} reference.',
      },
      RETURN_ERRORS_PARAM,
    ],
    getContent: [
      BASE_URL_PARAM,
      AUTH_PARAM,
      NODE_PARAM,
      OPTIONAL_CONTENT_TYPE_PARAM,
      {
        name: 'include',
        type: 'string',
        label: 'Include',
        description:
          'Comma-separated relationship names to include (JSON:API "include" param), e.g. "field_tags". The related entities come back in the node\'s "included" array.',
      },
      RETURN_ERRORS_PARAM,
    ],
    updateContent: [
      BASE_URL_PARAM,
      AUTH_PARAM,
      NODE_PARAM,
      OPTIONAL_CONTENT_TYPE_PARAM,
      {
        name: 'attributes',
        type: 'variable',
        component: 'textarea',
        label: 'Attributes',
        description:
          'Field values to update, as literal JSON or a {= varName =} reference. At least one of attributes/relationships is required.',
      },
      {
        name: 'relationships',
        type: 'variable',
        component: 'textarea',
        label: 'Relationships',
        description: 'Relationship values to update, as literal JSON or a {= varName =} reference.',
      },
      RETURN_ERRORS_PARAM,
    ],
    deleteContent: [BASE_URL_PARAM, AUTH_PARAM, NODE_PARAM, OPTIONAL_CONTENT_TYPE_PARAM, RETURN_ERRORS_PARAM],
    apiCall: [
      BASE_URL_PARAM,
      AUTH_PARAM,
      {
        name: 'method',
        type: 'string',
        label: 'Method',
        enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
        default: 'GET',
        required: true,
      },
      {
        name: 'path',
        type: 'string',
        label: 'Path',
        description: "Path (and query string) relative to Base URL, e.g. '/jsonapi/node/article?filter[status]=1'.",
        required: true,
      },
      {
        name: 'headers',
        type: 'variable',
        component: 'textarea',
        label: 'Headers',
        description:
          'Optional extra headers object, e.g. { "X-Custom": "value" }. Type literal JSON, or a {= varName =} reference.',
      },
      {
        name: 'body',
        type: 'variable',
        component: 'textarea',
        label: 'Body',
        description:
          'Optional request body — not allowed with GET/HEAD. Type it directly (JSON, form-encoded, XML, anything — sent as-is), or a {= varName =} reference to an object variable (JSON-stringified automatically).',
      },
      RETURN_ERRORS_PARAM,
    ],
  },

  returns: {
    createContent: 'object',
    getContent: 'object',
    updateContent: 'object',
    deleteContent: 'object',
    apiCall: 'any',
  },

  docs: {
    createContent: {
      description:
        'Creates a node (article, page, ...) of the given content type and returns it (its "id" is the UUID; attributes.drupal_internal__nid is the node ID).',
      example:
        "- group: drupal\n  name: createContent\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ drupalAuth }}'\n    contentType: article\n    attributes:\n      title: 'Hello from Tipeline'\n      body:\n        value: '<p>Created via the API</p>'\n        format: basic_html\n  destination: newNode",
    },
    getContent: {
      description:
        'Gets a node by node ID, UUID or URL. The content type is optional; without it the plugin finds it. With "include", the related entities (e.g. tags) are added to the node as an "included" array.',
      example:
        "- group: drupal\n  name: getContent\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ drupalAuth }}'\n    node: '42'\n  destination: fetchedNode",
    },
    updateContent: {
      description:
        'Updates a node given by node ID, UUID or URL. Pass "attributes" and/or "relationships"; at least one is required. Fields you leave out keep their current values. With "returnErrors" on, a refused update returns { error, status } instead of failing the step.',
      example:
        "- group: drupal\n  name: updateContent\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ drupalAuth }}'\n    node: '{{ newNode.id }}'\n    contentType: article\n    attributes:\n      title: 'Updated title'\n    returnErrors: true\n  destination: updatedNode",
    },
    deleteContent: {
      description:
        'Deletes a node given by node ID, UUID or URL, for good (Drupal has no trash). Returns its uuid and content type, so a workflow can log what it removed.',
      example:
        "- group: drupal\n  name: deleteContent\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ drupalAuth }}'\n    node: '{{ newNode.id }}'\n    contentType: article",
    },
    apiCall: {
      description:
        'Performs an arbitrary authorized API call against the Drupal site (JSON:API or any other authenticated endpoint on it).',
      example:
        "- group: drupal\n  name: apiCall\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ drupalAuth }}'\n    method: GET\n    path: '/jsonapi/node/article?filter[status]=1&sort=-created'\n  destination: publishedArticles",
    },
  },
};
