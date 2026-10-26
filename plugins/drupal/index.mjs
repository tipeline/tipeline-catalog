/**
 * Drupal plugin — create, read, update, and delete content via Drupal's
 * JSON:API module, plus a generic authorized "API Call" action. Mirrors
 * Make.com's Drupal integration (Create/Get/Update/Delete a Content, Make an
 * API Call).
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder to ~/Tipeline/plugins/drupal. The
 * core engine loads the plugin automatically on startup (or via a hot-reload
 * call to PluginLoader.reloadSingle for this path). No extra npm deps —
 * everything here runs on Node's built-in fetch.
 *
 * Requirements on the Drupal site: the core JSON:API module must be enabled
 * (admin/modules). Authentication is up to you — see "Auth" below.
 *
 * Auth: this plugin doesn't assume any particular auth scheme — every action
 * takes a plain `auth` string and sends it as the request's Authorization
 * header verbatim (scheme included). It has no idea what a credential looks
 * like, the same way google-docs just takes a plain `accessToken` string.
 * That means swapping auth methods is a task-YAML change, not a plugin
 * change:
 *
 *   - HTTP Basic Auth (Drupal core ships the `basic_auth` module since 8.x —
 *     just enable it). Build the header value with the built-in `api`
 *     group's `basicAuth` action, which base64-encodes "username:password"
 *     — no network call, Basic Auth has no separate login step:
 *
 *       - group: api
 *         name: basicAuth
 *         params:
 *           username: '{{ env.DRUPAL_USER }}'
 *           password: '{{ env.DRUPAL_PASS }}'
 *         destination: _global.drupalAuth
 *       # then on every drupal.* action:
 *       #   auth: 'Basic {{ _global.drupalAuth }}'
 *
 *   - OAuth2 (e.g. the `simple_oauth` contrib module) or a JWT: obtain the
 *     token however that scheme requires — the built-in `api` group's `auth`
 *     action (type: oauth2) for a real OAuth2 flow, or your own means for a
 *     JWT — store it in a global variable, and reuse it the same way:
 *
 *       #   auth: 'Bearer {{ _global.drupalToken.access_token }}'
 *
 * Either way, `auth` is reused across every action below alongside `baseUrl`
 * (the site's root URL, e.g. https://example.com — no trailing slash needed).
 *
 * Content shape: `attributes`/`relationships` follow Drupal's JSON:API
 * envelope directly (e.g. attributes: { title, body: { value, format } }) —
 * see https://www.drupal.org/docs/core-modules-and-themes/core-modules/jsonapi-module
 * for each content type's exact field names.
 *
 * Usage in a task YAML: see plugins/drupal/examples/drupal-demo.yml
 */

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`drupal.${actionName}: "${name}" param is required`);
  }
  return value;
}

// attributes/relationships/headers are structural (merged into a JSON object
// before being sent) — if the builder's free-text field held a literal JSON
// object the user typed, it arrives here as a plain string and needs
// parsing. A value that's already an object (resolved from a {= name =}
// variable reference) passes through unchanged.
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

async function drupalFetch(baseUrl, auth, pathAndQuery, init = {}) {
  const url = `${baseUrl.replace(/\/$/, '')}${pathAndQuery}`;
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: auth,
      Accept: 'application/vnd.api+json',
      ...init.headers,
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Drupal JSON:API error: ${response.status} ${response.statusText} - ${body}`);
  }

  return response;
}

export default {
  group: 'drupal',
  name: 'Drupal Plugin',
  description:
    'Creates, reads, updates, and deletes Drupal content via JSON:API, plus a generic authorized API call.',
  author: 'Tipeline',
  version: '1.0.6',
  image: 'image.png',

  actions: {
    async createContent(params) {
      const baseUrl = requireParam(params, 'baseUrl', 'createContent');
      const auth = requireParam(params, 'auth', 'createContent');
      const contentType = requireParam(params, 'contentType', 'createContent');
      const attributes = parseJsonParam(
        requireParam(params, 'attributes', 'createContent'),
        'attributes',
        'createContent'
      );
      const relationships = parseJsonParam(params?.relationships, 'relationships', 'createContent');

      const response = await drupalFetch(baseUrl, auth, `/jsonapi/node/${contentType}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/vnd.api+json' },
        body: JSON.stringify({
          data: {
            type: `node--${contentType}`,
            attributes,
            ...(relationships ? { relationships } : {}),
          },
        }),
      });

      return (await response.json()).data;
    },

    async getContent(params) {
      const baseUrl = requireParam(params, 'baseUrl', 'getContent');
      const auth = requireParam(params, 'auth', 'getContent');
      const contentType = requireParam(params, 'contentType', 'getContent');
      const uuid = requireParam(params, 'uuid', 'getContent');
      const include = params?.include;

      const query = include ? `?include=${encodeURIComponent(include)}` : '';
      const response = await drupalFetch(
        baseUrl,
        auth,
        `/jsonapi/node/${contentType}/${uuid}${query}`
      );

      return (await response.json()).data;
    },

    async updateContent(params) {
      const baseUrl = requireParam(params, 'baseUrl', 'updateContent');
      const auth = requireParam(params, 'auth', 'updateContent');
      const contentType = requireParam(params, 'contentType', 'updateContent');
      const uuid = requireParam(params, 'uuid', 'updateContent');
      const attributes = parseJsonParam(params?.attributes, 'attributes', 'updateContent');
      const relationships = parseJsonParam(params?.relationships, 'relationships', 'updateContent');

      if (!attributes && !relationships) {
        throw new Error(
          'drupal.updateContent: at least one of "attributes" or "relationships" is required'
        );
      }

      const response = await drupalFetch(baseUrl, auth, `/jsonapi/node/${contentType}/${uuid}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/vnd.api+json' },
        body: JSON.stringify({
          data: {
            type: `node--${contentType}`,
            id: uuid,
            ...(attributes ? { attributes } : {}),
            ...(relationships ? { relationships } : {}),
          },
        }),
      });

      return (await response.json()).data;
    },

    async deleteContent(params) {
      const baseUrl = requireParam(params, 'baseUrl', 'deleteContent');
      const auth = requireParam(params, 'auth', 'deleteContent');
      const contentType = requireParam(params, 'contentType', 'deleteContent');
      const uuid = requireParam(params, 'uuid', 'deleteContent');

      await drupalFetch(baseUrl, auth, `/jsonapi/node/${contentType}/${uuid}`, {
        method: 'DELETE',
      });

      return { uuid, deleted: true };
    },

    async apiCall(params) {
      const baseUrl = requireParam(params, 'baseUrl', 'apiCall');
      const auth = requireParam(params, 'auth', 'apiCall');
      const path = requireParam(params, 'path', 'apiCall');
      const method = params?.method || 'GET';
      const headers = parseJsonParam(params?.headers, 'headers', 'apiCall');
      let body = params?.body;
      // An unselected/empty textarea submits '' rather than omitting the key,
      // so '' is treated as "no value" the same way requireParam does above.
      // Unlike attributes/headers, body isn't parsed here: it's sent as raw
      // request bytes either way — a literal string typed in the textarea is
      // already the exact bytes to send (JSON or otherwise), and an object
      // resolved from a {= name =} reference gets JSON.stringify'd below.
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
  },

  params: {
    createContent: [
      {
        name: 'baseUrl',
        type: 'string',
        label: 'Base URL',
        description: "Site root only, e.g. 'https://example.com' — no trailing slash, and don't include /jsonapi here, the plugin appends the JSON:API path itself.",
        required: true,
      },
      {
        name: 'auth',
        type: 'string',
        label: 'Auth',
        description:
          "Full Authorization header value — scheme and all. Basic Auth: 'Basic {{ _global.drupalAuth }}' (build the value with api.basicAuth). OAuth2/JWT: 'Bearer {{ _global.drupalToken.access_token }}' (build it with api.auth or your own JWT action). The plugin sends whatever you pass here verbatim.",
        required: true,
      },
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
    ],
    getContent: [
      {
        name: 'baseUrl',
        type: 'string',
        label: 'Base URL',
        description: "Site root only, e.g. 'https://example.com' — no trailing slash, and don't include /jsonapi here, the plugin appends the JSON:API path itself.",
        required: true,
      },
      {
        name: 'auth',
        type: 'string',
        label: 'Auth',
        description:
          "Full Authorization header value — scheme and all. Basic Auth: 'Basic {{ _global.drupalAuth }}' (build the value with api.basicAuth). OAuth2/JWT: 'Bearer {{ _global.drupalToken.access_token }}' (build it with api.auth or your own JWT action). The plugin sends whatever you pass here verbatim.",
        required: true,
      },
      { name: 'contentType', type: 'string', label: 'Content Type', required: true },
      { name: 'uuid', type: 'string', label: 'UUID', required: true },
      {
        name: 'include',
        type: 'string',
        label: 'Include',
        description: 'Comma-separated relationship names to include (JSON:API "include" param), e.g. "field_tags".',
      },
    ],
    updateContent: [
      {
        name: 'baseUrl',
        type: 'string',
        label: 'Base URL',
        description: "Site root only, e.g. 'https://example.com' — no trailing slash, and don't include /jsonapi here, the plugin appends the JSON:API path itself.",
        required: true,
      },
      {
        name: 'auth',
        type: 'string',
        label: 'Auth',
        description:
          "Full Authorization header value — scheme and all. Basic Auth: 'Basic {{ _global.drupalAuth }}' (build the value with api.basicAuth). OAuth2/JWT: 'Bearer {{ _global.drupalToken.access_token }}' (build it with api.auth or your own JWT action). The plugin sends whatever you pass here verbatim.",
        required: true,
      },
      { name: 'contentType', type: 'string', label: 'Content Type', required: true },
      { name: 'uuid', type: 'string', label: 'UUID', required: true },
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
    ],
    deleteContent: [
      {
        name: 'baseUrl',
        type: 'string',
        label: 'Base URL',
        description: "Site root only, e.g. 'https://example.com' — no trailing slash, and don't include /jsonapi here, the plugin appends the JSON:API path itself.",
        required: true,
      },
      {
        name: 'auth',
        type: 'string',
        label: 'Auth',
        description:
          "Full Authorization header value — scheme and all. Basic Auth: 'Basic {{ _global.drupalAuth }}' (build the value with api.basicAuth). OAuth2/JWT: 'Bearer {{ _global.drupalToken.access_token }}' (build it with api.auth or your own JWT action). The plugin sends whatever you pass here verbatim.",
        required: true,
      },
      { name: 'contentType', type: 'string', label: 'Content Type', required: true },
      { name: 'uuid', type: 'string', label: 'UUID', required: true },
    ],
    apiCall: [
      {
        name: 'baseUrl',
        type: 'string',
        label: 'Base URL',
        description: "Site root only, e.g. 'https://example.com' — no trailing slash, and don't include /jsonapi here, the plugin appends the JSON:API path itself.",
        required: true,
      },
      {
        name: 'auth',
        type: 'string',
        label: 'Auth',
        description:
          "Full Authorization header value — scheme and all. Basic Auth: 'Basic {{ _global.drupalAuth }}' (build the value with api.basicAuth). OAuth2/JWT: 'Bearer {{ _global.drupalToken.access_token }}' (build it with api.auth or your own JWT action). The plugin sends whatever you pass here verbatim.",
        required: true,
      },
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
    ],
  },

  // Shown in the builder's action dialog and the plugin detail page.
  // Declares each action's output type — used to filter/validate the
  // "destination" variable its result is written into.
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
        'Creates a new content item for the given content type via JSON:API and returns the created node.',
      example:
        "- group: drupal\n  name: createContent\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ _global.drupalAuth }}'\n    contentType: article\n    attributes:\n      title: 'Hello from Tipeline'\n      body:\n        value: '<p>Created via the API</p>'\n        format: basic_html\n  destination: newNode",
    },
    getContent: {
      description: "Retrieves a content item by UUID for the given content type.",
      example:
        "- group: drupal\n  name: getContent\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ _global.drupalAuth }}'\n    contentType: article\n    uuid: '{{ newNode.id }}'\n  destination: fetchedNode",
    },
    updateContent: {
      description:
        'Updates a content item by UUID. Pass "attributes" and/or "relationships" — at least one is required.',
      example:
        "- group: drupal\n  name: updateContent\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ _global.drupalAuth }}'\n    contentType: article\n    uuid: '{{ newNode.id }}'\n    attributes:\n      title: 'Updated title'\n  destination: updatedNode",
    },
    deleteContent: {
      description: 'Deletes a content item by UUID for the given content type.',
      example:
        "- group: drupal\n  name: deleteContent\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ _global.drupalAuth }}'\n    contentType: article\n    uuid: '{{ newNode.id }}'",
    },
    apiCall: {
      description:
        'Performs an arbitrary authorized API call against the Drupal site (JSON:API or any other authenticated endpoint on it).',
      example:
        "- group: drupal\n  name: apiCall\n  params:\n    baseUrl: 'https://example.com'\n    auth: 'Basic {{ _global.drupalAuth }}'\n    method: GET\n    path: '/jsonapi/node/article?filter[status]=1&sort=-created'\n  destination: publishedArticles",
    },
  },
};
