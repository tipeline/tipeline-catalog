/**
 * Trello plugin — boards, lists and cards: create, update, move, comment on,
 * add checklists to and delete cards, via the Trello REST API v1.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/trello. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes an API key and a token (`apiKey`, `token`).
 * Create a Power-Up at https://trello.com/power-ups/admin, open its API key
 * page, copy the key, then follow the "Token" link there to authorize your
 * account and copy the token. Workflows read them from ~/.tipeline/.env as
 * {{ _env.TRELLO_API_KEY }} and {{ _env.TRELLO_TOKEN }}. They are sent in an
 * Authorization header, not the URL, so they don't end up in logs.
 *
 * IDs: boards and cards take their link (https://trello.com/b/..., /c/...)
 * or ID. Lists take an ID, or a name together with the board. Labels and
 * members take names (or IDs), looked up on the card's board.
 *
 * Usage in a task YAML: see plugins/trello/examples/trello-demo.yml
 */

const API_URL = 'https://api.trello.com/1';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`trello.${actionName}: "${name}" param is required`);
  }
  return value;
}

// Lists (labels, members, checklist items) come as an array from a
// {= name =} reference, a JSON array typed in a textarea, or a
// comma/newline-separated string.
function parseList(value, separator = /[\n,]/) {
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
    .split(separator)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isTrue(value) {
  return value === true || value === 'true';
}

async function trelloFetch(path, auth, { method = 'GET', query = {}, body } = {}) {
  const search = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
  const url = `${API_URL}${path}${search.size ? `?${search}` : ''}`;
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `OAuth oauth_consumer_key="${auth.apiKey}", oauth_token="${auth.token}"`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const text = await response.text();
    let message = text;
    try {
      message = JSON.parse(text).message ?? text;
    } catch {
      // Trello often answers with plain text ("invalid token")
    }
    throw new Error(`Trello API error: ${response.status} ${response.statusText} - ${message}`);
  }
  return await response.json();
}

function authOf(params, actionName) {
  return {
    apiKey: String(requireParam(params, 'apiKey', actionName)).trim(),
    token: String(requireParam(params, 'token', actionName)).trim(),
  };
}

// "https://trello.com/b/AbC123/my-board" → "AbC123"; IDs and shortLinks
// both work wherever the API takes an ID.
function boardIdOf(value) {
  return /trello\.com\/b\/([\w]+)/.exec(String(value))?.[1] ?? String(value).trim();
}

function cardIdOf(value) {
  return /trello\.com\/c\/([\w]+)/.exec(String(value))?.[1] ?? String(value).trim();
}

const isTrelloId = (value) => /^[0-9a-f]{24}$/i.test(String(value).trim());

// A list ID, or a list name on the given board.
async function resolveList(auth, value, board, actionName, name = 'list') {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`trello.${actionName}: "${name}" param is required`);
  if (isTrelloId(text)) return text;
  if (!board) throw new Error(`trello.${actionName}: "board" is required to find the list named "${text}" (or pass the list's ID)`);
  const lists = await trelloFetch(`/boards/${boardIdOf(board)}/lists`, auth, { query: { filter: 'open', fields: 'name' } });
  const found = lists.find((l) => l.name.toLowerCase() === text.toLowerCase());
  if (!found) {
    throw new Error(`trello.${actionName}: no list named "${text}" on the board (lists: ${lists.map((l) => l.name).join(', ')})`);
  }
  return found.id;
}

// Label names/colors or IDs → IDs, from the board's labels.
async function resolveLabels(auth, boardId, values, actionName) {
  if (!values.length) return [];
  if (values.every(isTrelloId)) return values;
  const labels = await trelloFetch(`/boards/${boardId}/labels`, auth, { query: { fields: 'name,color', limit: 1000 } });
  return values.map((value) => {
    if (isTrelloId(value)) return value;
    const found =
      labels.find((l) => l.name && l.name.toLowerCase() === value.toLowerCase()) ??
      labels.find((l) => !l.name && l.color === value.toLowerCase());
    if (!found) {
      const names = labels.map((l) => l.name || l.color).join(', ');
      throw new Error(`trello.${actionName}: no label "${value}" on the board (labels: ${names})`);
    }
    return found.id;
  });
}

// Usernames, full names or IDs → member IDs, from the board's members.
async function resolveMembers(auth, boardId, values, actionName) {
  if (!values.length) return [];
  if (values.every(isTrelloId)) return values;
  const members = await trelloFetch(`/boards/${boardId}/members`, auth, { query: { fields: 'username,fullName' } });
  return values.map((value) => {
    if (isTrelloId(value)) return value;
    const wanted = value.replace(/^@/, '').toLowerCase();
    const found = members.find((m) => m.username.toLowerCase() === wanted || m.fullName?.toLowerCase() === wanted);
    if (!found) throw new Error(`trello.${actionName}: "${value}" is not a member of the board`);
    return found.id;
  });
}

function dateOf(value, actionName, name) {
  if (value === undefined || value === null || value === '') return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`trello.${actionName}: "${name}" is not a date: ${value}`);
  return date.toISOString();
}

function positionOf(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return value === 'top' || value === 'bottom' ? value : Number(value);
}

function simplifyCard(card) {
  return {
    id: card.id,
    name: card.name,
    description: card.desc ?? '',
    listId: card.idList,
    boardId: card.idBoard,
    due: card.due ?? null,
    dueComplete: Boolean(card.dueComplete),
    start: card.start ?? null,
    closed: Boolean(card.closed),
    labels: (card.labels ?? []).map((l) => l.name || l.color),
    memberIds: card.idMembers ?? [],
    lastActivity: card.dateLastActivity ?? null,
    url: card.url ?? card.shortUrl ?? null,
  };
}

const AUTH_PARAMS = [
  { name: 'apiKey', type: 'string', label: 'API Key', description: 'e.g. {{ _env.TRELLO_API_KEY }}.', required: true },
  { name: 'token', type: 'string', label: 'Token', description: 'e.g. {{ _env.TRELLO_TOKEN }}.', required: true },
];

const BOARD_PARAM = { name: 'board', type: 'string', label: 'Board', description: "The board's link or ID.", required: true };

const CARD_PARAM = { name: 'card', type: 'string', label: 'Card', description: "The card's link or ID, e.g. {{ card.url }}.", required: true };

const CARD_FIELD_PARAMS = [
  { name: 'description', type: 'string', component: 'textarea', label: 'Description', description: 'Markdown.' },
  { name: 'due', type: 'date', component: 'datetime', label: 'Due' },
  { name: 'start', type: 'date', component: 'datetime', label: 'Start' },
  { name: 'labels', type: 'variable', component: 'textarea', label: 'Labels', description: 'Label names (or colors for unnamed labels), comma-separated or a list.' },
  { name: 'members', type: 'variable', component: 'textarea', label: 'Members', description: 'Usernames or full names of board members, comma-separated or a list.' },
];

export default {
  group: 'trello',
  name: 'Trello',
  description: 'Lists Trello boards, lists and cards, and creates, updates, moves, comments on, adds checklists to, archives and deletes cards.',
  author: 'Tipeline',
  version: '1.0.0',
  image: 'image.png',

  actions: {
    async listBoards(params) {
      const auth = authOf(params, 'listBoards');
      const boards = await trelloFetch('/members/me/boards', auth, {
        query: { filter: isTrue(params?.includeClosed) ? 'all' : 'open', fields: 'name,desc,url,closed,dateLastActivity,idOrganization' },
      });
      return boards.map((b) => ({
        id: b.id,
        name: b.name,
        description: b.desc ?? '',
        closed: Boolean(b.closed),
        workspaceId: b.idOrganization ?? null,
        lastActivity: b.dateLastActivity ?? null,
        url: b.url,
      }));
    },

    async listLists(params) {
      const auth = authOf(params, 'listLists');
      const board = boardIdOf(requireParam(params, 'board', 'listLists'));
      const lists = await trelloFetch(`/boards/${board}/lists`, auth, {
        query: { filter: isTrue(params?.includeClosed) ? 'all' : 'open', fields: 'name,closed,pos,idBoard' },
      });
      return lists.map((l) => ({ id: l.id, name: l.name, closed: Boolean(l.closed), position: l.pos, boardId: l.idBoard }));
    },

    // Cards on a board, or in one list of it.
    async listCards(params) {
      const auth = authOf(params, 'listCards');
      const filter = isTrue(params?.includeClosed) ? 'all' : 'open';
      let cards;
      if (params?.list) {
        const listId = await resolveList(auth, params.list, params?.board, 'listCards');
        cards = await trelloFetch(`/lists/${listId}/cards`, auth, { query: { filter } });
      } else {
        const board = boardIdOf(requireParam(params, 'board', 'listCards'));
        cards = await trelloFetch(`/boards/${board}/cards/${filter}`, auth);
      }
      return cards.map(simplifyCard);
    },

    async getCard(params) {
      const auth = authOf(params, 'getCard');
      const card = await trelloFetch(`/cards/${cardIdOf(requireParam(params, 'card', 'getCard'))}`, auth, {
        query: { checklists: 'all', checklist_fields: 'name' },
      });
      return {
        ...simplifyCard(card),
        checklists: (card.checklists ?? []).map((c) => ({
          id: c.id,
          name: c.name,
          items: (c.checkItems ?? []).map((i) => ({ id: i.id, name: i.name, done: i.state === 'complete' })),
        })),
      };
    },

    async createCard(params) {
      const auth = authOf(params, 'createCard');
      const name = requireParam(params, 'name', 'createCard');
      const listId = await resolveList(auth, params?.list, params?.board, 'createCard');
      const labels = parseList(params?.labels);
      const members = parseList(params?.members);
      const boardId = labels.length || members.length ? (await trelloFetch(`/lists/${listId}`, auth, { query: { fields: 'idBoard' } })).idBoard : null;

      const card = await trelloFetch('/cards', auth, {
        method: 'POST',
        body: {
          idList: listId,
          name: String(name),
          ...(params?.description ? { desc: String(params.description) } : {}),
          ...(params?.due ? { due: dateOf(params.due, 'createCard', 'due') } : {}),
          ...(params?.start ? { start: dateOf(params.start, 'createCard', 'start') } : {}),
          ...(params?.position ? { pos: positionOf(params.position) } : {}),
          ...(labels.length ? { idLabels: (await resolveLabels(auth, boardId, labels, 'createCard')).join(',') } : {}),
          ...(members.length ? { idMembers: (await resolveMembers(auth, boardId, members, 'createCard')).join(',') } : {}),
          ...(params?.link ? { urlSource: String(params.link) } : {}),
        },
      });
      return simplifyCard(card);
    },

    async updateCard(params) {
      const auth = authOf(params, 'updateCard');
      const cardId = cardIdOf(requireParam(params, 'card', 'updateCard'));
      const labels = parseList(params?.labels);
      const members = parseList(params?.members);
      const boardId = labels.length || members.length ? (await trelloFetch(`/cards/${cardId}`, auth, { query: { fields: 'idBoard' } })).idBoard : null;

      const body = {
        ...(params?.name ? { name: String(params.name) } : {}),
        ...(params?.description ? { desc: String(params.description) } : {}),
        ...(params?.due ? { due: dateOf(params.due, 'updateCard', 'due') } : {}),
        ...(params?.start ? { start: dateOf(params.start, 'updateCard', 'start') } : {}),
        ...(labels.length ? { idLabels: (await resolveLabels(auth, boardId, labels, 'updateCard')).join(',') } : {}),
        ...(members.length ? { idMembers: (await resolveMembers(auth, boardId, members, 'updateCard')).join(',') } : {}),
      };
      // Three-way switches: unchanged unless set to yes/no.
      if (params?.dueComplete === 'yes' || params?.dueComplete === 'no') body.dueComplete = params.dueComplete === 'yes';
      if (params?.archived === 'yes' || params?.archived === 'no') body.closed = params.archived === 'yes';
      if (isTrue(params?.clearDue)) body.due = null;
      if (Object.keys(body).length === 0) {
        throw new Error('trello.updateCard: nothing to change — pass a name, description, due date, labels, members, or set Done/Archived');
      }
      return simplifyCard(await trelloFetch(`/cards/${cardId}`, auth, { method: 'PUT', body }));
    },

    // To another list on the same board (by name or ID), or to another board.
    async moveCard(params) {
      const auth = authOf(params, 'moveCard');
      const cardId = cardIdOf(requireParam(params, 'card', 'moveCard'));
      const board = params?.board ? boardIdOf(params.board) : (await trelloFetch(`/cards/${cardId}`, auth, { query: { fields: 'idBoard' } })).idBoard;
      const listId = await resolveList(auth, params?.list, board, 'moveCard');
      const card = await trelloFetch(`/cards/${cardId}`, auth, {
        method: 'PUT',
        body: { idList: listId, ...(params?.board ? { idBoard: board } : {}), pos: positionOf(params?.position) ?? 'top' },
      });
      return simplifyCard(card);
    },

    async addComment(params) {
      const auth = authOf(params, 'addComment');
      const cardId = cardIdOf(requireParam(params, 'card', 'addComment'));
      const text = requireParam(params, 'text', 'addComment');
      const action = await trelloFetch(`/cards/${cardId}/actions/comments`, auth, { method: 'POST', query: { text: String(text) } });
      return { id: action.id, cardId: action.data?.card?.id ?? cardId, text: action.data?.text ?? String(text), date: action.date };
    },

    async addChecklist(params) {
      const auth = authOf(params, 'addChecklist');
      const cardId = cardIdOf(requireParam(params, 'card', 'addChecklist'));
      // Items are one per line (commas are common inside items), or a list.
      const items = parseList(params?.items, /\n/);
      const checklist = await trelloFetch(`/cards/${cardId}/checklists`, auth, {
        method: 'POST',
        query: { name: String(params?.name || 'Checklist') },
      });
      const added = [];
      for (const item of items) {
        const checked = /^\[[xX]\]\s*/.test(item);
        const created = await trelloFetch(`/checklists/${checklist.id}/checkItems`, auth, {
          method: 'POST',
          query: { name: item.replace(/^\[[ xX]?\]\s*/, ''), checked },
        });
        added.push({ id: created.id, name: created.name, done: created.state === 'complete' });
      }
      return { id: checklist.id, name: checklist.name, cardId, items: added };
    },

    // Archives by default (it can be restored from the board's archive);
    // deletes for good only with `permanent` on.
    async deleteCard(params) {
      const auth = authOf(params, 'deleteCard');
      const cardId = cardIdOf(requireParam(params, 'card', 'deleteCard'));
      if (isTrue(params?.permanent)) {
        await trelloFetch(`/cards/${cardId}`, auth, { method: 'DELETE' });
        return { deleted: true, archived: false, id: cardId };
      }
      await trelloFetch(`/cards/${cardId}`, auth, { method: 'PUT', body: { closed: true } });
      return { deleted: false, archived: true, id: cardId };
    },
  },

  params: {
    listBoards: [...AUTH_PARAMS, { name: 'includeClosed', type: 'boolean', label: 'Include closed boards', default: false }],
    listLists: [...AUTH_PARAMS, BOARD_PARAM, { name: 'includeClosed', type: 'boolean', label: 'Include archived lists', default: false }],
    listCards: [
      ...AUTH_PARAMS,
      { ...BOARD_PARAM, required: false, description: "The board's link or ID. Needed unless List is a list ID." },
      { name: 'list', type: 'string', label: 'List', description: 'Only cards in this list (name or ID). Empty = the whole board.' },
      { name: 'includeClosed', type: 'boolean', label: 'Include archived cards', default: false },
    ],
    getCard: [...AUTH_PARAMS, CARD_PARAM],
    createCard: [
      ...AUTH_PARAMS,
      { name: 'list', type: 'string', label: 'List', description: 'The list to add it to: its ID, or its name with Board.', required: true },
      { ...BOARD_PARAM, required: false, description: "The board's link or ID, when List is a name." },
      { name: 'name', type: 'string', label: 'Title', required: true },
      ...CARD_FIELD_PARAMS,
      { name: 'position', type: 'string', label: 'Position', description: 'top, bottom (default) or a number.' },
      { name: 'link', type: 'string', label: 'Attach link', description: 'A URL to attach to the card.' },
    ],
    updateCard: [
      ...AUTH_PARAMS,
      CARD_PARAM,
      { name: 'name', type: 'string', label: 'Title', description: 'Empty = unchanged.' },
      ...CARD_FIELD_PARAMS.map((p) => ({ ...p, description: `${p.description ?? ''} Empty = unchanged.`.trim() })),
      { name: 'clearDue', type: 'boolean', label: 'Remove due date', default: false },
      { name: 'dueComplete', type: 'string', label: 'Done', enum: ['unchanged', 'yes', 'no'], default: 'unchanged', description: 'Marks the due date complete.' },
      { name: 'archived', type: 'string', label: 'Archived', enum: ['unchanged', 'yes', 'no'], default: 'unchanged' },
    ],
    moveCard: [
      ...AUTH_PARAMS,
      CARD_PARAM,
      { name: 'list', type: 'string', label: 'To list', description: 'Name or ID of the list to move it to.', required: true },
      { name: 'board', type: 'string', label: 'To board', description: 'Only to move it to another board (link or ID).' },
      { name: 'position', type: 'string', label: 'Position', description: 'top (default), bottom or a number.' },
    ],
    addComment: [...AUTH_PARAMS, CARD_PARAM, { name: 'text', type: 'string', component: 'textarea', label: 'Comment', required: true }],
    addChecklist: [
      ...AUTH_PARAMS,
      CARD_PARAM,
      { name: 'name', type: 'string', label: 'Checklist name', default: 'Checklist' },
      {
        name: 'items',
        type: 'variable',
        component: 'textarea',
        label: 'Items',
        description: 'One item per line, or a list. Start an item with [x] to add it already checked.',
      },
    ],
    deleteCard: [
      ...AUTH_PARAMS,
      CARD_PARAM,
      { name: 'permanent', type: 'boolean', label: 'Delete for good', description: "Off (default): archives the card, which can be restored. On: deletes it; it can't be undone.", default: false },
    ],
  },

  returns: {
    listBoards: 'array',
    listLists: 'array',
    listCards: 'array',
    getCard: 'object',
    createCard: 'object',
    updateCard: 'object',
    moveCard: 'object',
    addComment: 'object',
    addChecklist: 'object',
    deleteCard: 'object',
  },

  docs: {
    listBoards: {
      description: 'Lists your boards with id, name, description and url.',
      example:
        "- group: trello\n  name: listBoards\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n  destination: boards",
    },
    listLists: {
      description: "Lists a board's lists (columns) in order, with id and name.",
      example:
        "- group: trello\n  name: listLists\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    board: '{{ _env.TRELLO_BOARD }}'\n  destination: lists",
    },
    listCards: {
      description: 'Lists the cards on a board or in one list, with name, description, due date, labels and url.',
      example:
        "- group: trello\n  name: listCards\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    board: '{{ _env.TRELLO_BOARD }}'\n    list: Doing\n  destination: cards",
    },
    getCard: {
      description: 'Returns one card with its checklists and their items.',
      example:
        "- group: trello\n  name: getCard\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    card: '{{ card.url }}'\n  destination: details",
    },
    createCard: {
      description: 'Adds a card to a list, with description, dates, labels and members by name. Returns id and url.',
      example:
        "- group: trello\n  name: createCard\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    board: '{{ _env.TRELLO_BOARD }}'\n    list: To Do\n    name: Call Ana\n    labels: urgent\n  destination: card",
    },
    updateCard: {
      description: "Changes a card's title, description, dates, labels or members, marks it done, or archives it.",
      example:
        "- group: trello\n  name: updateCard\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    card: '{{ card.url }}'\n    dueComplete: 'yes'",
    },
    moveCard: {
      description: 'Moves a card to another list (by name or ID), or to another board.',
      example:
        "- group: trello\n  name: moveCard\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    card: '{{ card.url }}'\n    list: Done",
    },
    addComment: {
      description: 'Comments on a card.',
      example:
        "- group: trello\n  name: addComment\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    card: '{{ card.url }}'\n    text: Sent the quote.",
    },
    addChecklist: {
      description: 'Adds a checklist with items (one per line) to a card.',
      example:
        "- group: trello\n  name: addChecklist\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    card: '{{ card.url }}'\n    name: Launch\n    items: \"Write post\\nSchedule tweet\"",
    },
    deleteCard: {
      description: 'Archives a card, or with "Delete for good" on, deletes it permanently.',
      example:
        "- group: trello\n  name: deleteCard\n  params:\n    apiKey: '{{ _env.TRELLO_API_KEY }}'\n    token: '{{ _env.TRELLO_TOKEN }}'\n    card: '{{ card.url }}'\n    permanent: true",
    },
  },
};
