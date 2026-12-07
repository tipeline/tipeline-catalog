/**
 * Microsoft Teams plugin — post and reply in channels, send chat messages to
 * people, and list teams, channels and chats, via Microsoft Graph v1.0.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/teams. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) against login.microsoftonline.com
 * first, with the scopes Team.ReadBasic.All, Channel.ReadBasic.All,
 * ChannelMessage.Send, Chat.ReadWrite, User.Read and offline_access, then
 * pass its access_token into these actions as `accessToken`. Messages are
 * sent as the signed-in person. Teams needs a work or school account.
 *
 * Teams, channels and chats: `team` takes a team's name or id; `channel` a
 * channel's name, id, or link (Get link to channel), which carries the team
 * too. Message params take a message link (Copy link) or an id.
 *
 * Usage in a task YAML: see plugins/teams/examples/teams-demo.yml
 */

const GRAPH_URL = 'https://graph.microsoft.com/v1.0';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`teams.${actionName}: "${name}" param is required`);
  }
  return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function graphFetch(url, accessToken, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url.startsWith('http') ? url : `${GRAPH_URL}${url}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    if (response.status === 429 && attempt === 0) {
      await sleep(Math.min(Number(response.headers.get('retry-after')) || 2, 30) * 1000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try {
        const error = JSON.parse(body).error;
        message = [error?.code, error?.message].filter(Boolean).join(': ') || body;
      } catch {
        // not JSON — keep the raw body
      }
      throw new Error(`Microsoft Graph API error: ${response.status} ${response.statusText} - ${message}`);
    }
    return response.status === 204 ? null : await response.json();
  }
}

async function listAll(url, accessToken) {
  const items = [];
  for (let next = url; next; ) {
    const page = await graphFetch(next, accessToken);
    items.push(...page.value);
    next = page['@odata.nextLink'];
  }
  return items;
}

// Teams links: /l/channel/<channelId>/<name>?groupId=<teamId>
//              /l/message/<channelId>/<messageId>?groupId=<teamId>&parentMessageId=<id>
function parseLink(value) {
  const text = String(value ?? '');
  const match = /teams\.microsoft\.com\/l\/(channel|message)\/([^/?]+)(?:\/([^/?]+))?/.exec(text);
  if (!match) return null;
  const query = new URLSearchParams(text.split('?')[1] ?? '');
  return {
    channelId: decodeURIComponent(match[2]),
    messageId: match[1] === 'message' ? match[3] : null,
    parentMessageId: query.get('parentMessageId'),
    teamId: query.get('groupId'),
  };
}

const isGuid = (text) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text);

async function resolveTeam(value, accessToken, actionName) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`teams.${actionName}: "team" param is required (or pass a channel link)`);
  if (isGuid(text)) return text;
  const teams = await listAll('/me/joinedTeams?$select=id,displayName', accessToken);
  const found = teams.find((t) => t.displayName.toLowerCase() === text.toLowerCase());
  if (!found) throw new Error(`teams.${actionName}: you're not in a team named "${text}" (teams: ${teams.map((t) => t.displayName).join(', ')})`);
  return found.id;
}

// { teamId, channelId } from a channel link, or a team plus a channel id/name.
async function resolveChannel(params, accessToken, actionName) {
  const channel = String(requireParam(params, 'channel', actionName)).trim();
  const link = parseLink(channel);
  if (link?.teamId) return { teamId: link.teamId, channelId: link.channelId };
  const teamId = await resolveTeam(params?.team, accessToken, actionName);
  if (/^19:.+@thread\./.test(channel)) return { teamId, channelId: channel };
  const channels = await listAll(`/teams/${teamId}/channels?$select=id,displayName`, accessToken);
  const found = channels.find((c) => c.displayName.toLowerCase() === channel.replace(/^#/, '').toLowerCase());
  if (!found) throw new Error(`teams.${actionName}: no channel named "${channel}" in the team (channels: ${channels.map((c) => c.displayName).join(', ')})`);
  return { teamId, channelId: found.id };
}

// Plain text is escaped and keeps its line breaks; HTML is sent as is.
function messageBody(params, actionName) {
  if (params?.html) return { contentType: 'html', content: String(params.html) };
  const text = requireParam(params, 'text', actionName);
  const escaped = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  return { contentType: 'html', content: escaped };
}

// HTML → plain text. Tags are removed until none are left: a single pass turns
// "<scr<b></b>ipt>" into "<script>".
function htmlToText(html) {
  let text = String(html ?? '').replace(/<br\s*\/?>/gi, '\n');
  let previous;
  do {
    previous = text;
    text = text.replace(/<[^<>]*>/g, '');
  } while (text !== previous);
  return text.trim();
}

function simplifyMessage(m) {
  return {
    id: m.id,
    replyToId: m.replyToId ?? null,
    from: m.from?.user?.displayName ?? m.from?.application?.displayName ?? null,
    subject: m.subject ?? null,
    text: htmlToText(m.body?.content),
    createdTime: m.createdDateTime,
    link: m.webUrl ?? null,
    chatId: m.chatId ?? null,
    channelId: m.channelIdentity?.channelId ?? null,
    teamId: m.channelIdentity?.teamId ?? null,
  };
}

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'Microsoft OAuth2 access token with the Teams scopes, e.g. {{ microsoftToken.access_token }}.',
  required: true,
};

const TEAM_PARAM = { name: 'team', type: 'string', label: 'Team', description: "The team's name or id. Empty when Channel is a link." };

const CHANNEL_PARAM = { name: 'channel', type: 'string', label: 'Channel', description: 'Channel name (General), id, or link (Get link to channel).', required: true };

const BODY_PARAMS = [
  { name: 'text', type: 'string', component: 'textarea', label: 'Text', description: 'Plain text; line breaks are kept.' },
  { name: 'html', type: 'html', label: 'HTML', description: 'Formatted message (<b>, <a href>, <ul>...). Used instead of Text when set.' },
];

export default {
  group: 'teams',
  name: 'Microsoft Teams',
  description: 'Posts and replies in Microsoft Teams channels, sends chat messages to people, and lists teams, channels and chats.',
  author: 'Tipeline',
  version: '1.0.0',
  image: 'image.png',

  actions: {
    async listTeams(params) {
      const accessToken = requireParam(params, 'accessToken', 'listTeams');
      const teams = await listAll('/me/joinedTeams?$select=id,displayName,description', accessToken);
      return teams.map((t) => ({ id: t.id, name: t.displayName, description: t.description ?? '' }));
    },

    async listChannels(params) {
      const accessToken = requireParam(params, 'accessToken', 'listChannels');
      const teamId = await resolveTeam(requireParam(params, 'team', 'listChannels'), accessToken, 'listChannels');
      const channels = await listAll(`/teams/${teamId}/channels?$select=id,displayName,description,membershipType,webUrl`, accessToken);
      return channels.map((c) => ({
        id: c.id,
        name: c.displayName,
        description: c.description ?? '',
        type: c.membershipType ?? 'standard',
        teamId,
        link: c.webUrl ?? null,
      }));
    },

    async sendChannelMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'sendChannelMessage');
      const { teamId, channelId } = await resolveChannel(params, accessToken, 'sendChannelMessage');
      const message = await graphFetch(`/teams/${teamId}/channels/${encodeURIComponent(channelId)}/messages`, accessToken, {
        method: 'POST',
        body: JSON.stringify({
          body: messageBody(params, 'sendChannelMessage'),
          ...(params?.subject ? { subject: String(params.subject) } : {}),
          ...(params?.importance && params.importance !== 'normal' ? { importance: params.importance } : {}),
        }),
      });
      return { ...simplifyMessage(message), teamId, channelId };
    },

    async replyToChannelMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'replyToChannelMessage');
      const messageValue = String(requireParam(params, 'message', 'replyToChannelMessage')).trim();
      const link = parseLink(messageValue);
      let teamId;
      let channelId;
      let messageId;
      if (link?.messageId && link.teamId) {
        // A link to a reply points at the reply; replies go to its thread.
        ({ teamId, channelId } = link);
        messageId = link.parentMessageId && link.parentMessageId !== link.messageId ? link.parentMessageId : link.messageId;
      } else {
        ({ teamId, channelId } = await resolveChannel(params, accessToken, 'replyToChannelMessage'));
        messageId = messageValue;
      }
      const reply = await graphFetch(`/teams/${teamId}/channels/${encodeURIComponent(channelId)}/messages/${messageId}/replies`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ body: messageBody(params, 'replyToChannelMessage') }),
      });
      return { ...simplifyMessage(reply), teamId, channelId };
    },

    // To a chat by id, or to a person by email (opening a 1:1 chat with them
    // if there isn't one yet).
    async sendChatMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'sendChatMessage');
      const to = String(requireParam(params, 'to', 'sendChatMessage')).trim();
      let chatId = to;
      if (to.includes('@') && !/^19:/.test(to)) {
        const me = await graphFetch('/me?$select=id', accessToken);
        const member = (user) => ({
          '@odata.type': '#microsoft.graph.aadUserConversationMember',
          roles: ['owner'],
          'user@odata.bind': `${GRAPH_URL}/users('${encodeURIComponent(user)}')`,
        });
        // Creating a 1:1 chat that already exists returns the existing one.
        const chat = await graphFetch('/chats', accessToken, {
          method: 'POST',
          body: JSON.stringify({ chatType: 'oneOnOne', members: [member(me.id), member(to)] }),
        });
        chatId = chat.id;
      }
      const message = await graphFetch(`/chats/${encodeURIComponent(chatId)}/messages`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ body: messageBody(params, 'sendChatMessage') }),
      });
      return { ...simplifyMessage(message), chatId };
    },

    async listChats(params) {
      const accessToken = requireParam(params, 'accessToken', 'listChats');
      const max = Math.min(Math.max(Number(params?.maxResults) || 50, 1), 1000);
      const chats = [];
      let url = '/me/chats?$expand=members&$top=50&$orderby=lastMessagePreview/createdDateTime desc';
      while (url && chats.length < max) {
        const page = await graphFetch(url, accessToken);
        chats.push(...page.value);
        url = page['@odata.nextLink'];
      }
      return chats.slice(0, max).map((c) => ({
        id: c.id,
        type: c.chatType,
        topic: c.topic ?? null,
        members: (c.members ?? []).map((m) => ({ name: m.displayName, email: m.email ?? null })),
        lastUpdated: c.lastUpdatedDateTime ?? null,
        link: c.webUrl ?? null,
      }));
    },
  },

  params: {
    listTeams: [ACCESS_TOKEN_PARAM],
    listChannels: [ACCESS_TOKEN_PARAM, { ...TEAM_PARAM, required: true, description: "The team's name or id." }],
    sendChannelMessage: [
      ACCESS_TOKEN_PARAM,
      CHANNEL_PARAM,
      TEAM_PARAM,
      ...BODY_PARAMS,
      { name: 'subject', type: 'string', label: 'Subject', description: 'A title shown above the message.' },
      { name: 'importance', type: 'string', label: 'Importance', enum: ['normal', 'high', 'urgent'], default: 'normal' },
    ],
    replyToChannelMessage: [
      ACCESS_TOKEN_PARAM,
      { name: 'message', type: 'string', label: 'Reply to', description: "The message's link (Copy link) or id, e.g. {{ posted.id }}.", required: true },
      { ...CHANNEL_PARAM, required: false, description: 'Channel name, id or link. Empty when "Reply to" is a link.' },
      TEAM_PARAM,
      ...BODY_PARAMS,
    ],
    sendChatMessage: [
      ACCESS_TOKEN_PARAM,
      { name: 'to', type: 'string', label: 'To', description: "A person's work email (opens a 1:1 chat), or a chat id from listChats.", required: true },
      ...BODY_PARAMS,
    ],
    listChats: [ACCESS_TOKEN_PARAM, { name: 'maxResults', type: 'number', label: 'Max chats', default: 50, min: 1, max: 1000 }],
  },

  returns: {
    listTeams: 'array',
    listChannels: 'array',
    sendChannelMessage: 'object',
    replyToChannelMessage: 'object',
    sendChatMessage: 'object',
    listChats: 'array',
  },

  docs: {
    listTeams: {
      description: "Lists the teams you're a member of, with id and name.",
      example: "- group: teams\n  name: listTeams\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n  destination: myTeams",
    },
    listChannels: {
      description: "Lists a team's channels with id, name, type and link.",
      example:
        "- group: teams\n  name: listChannels\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    team: Marketing\n  destination: channels",
    },
    sendChannelMessage: {
      description: 'Posts a message in a channel, as you. Returns its id and link.',
      example:
        "- group: teams\n  name: sendChannelMessage\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    team: Marketing\n    channel: General\n    subject: Weekly numbers\n    text: Sign-ups are up 12% this week.\n  destination: posted",
    },
    replyToChannelMessage: {
      description: 'Replies in the thread of a channel message, given its link or id.',
      example:
        "- group: teams\n  name: replyToChannelMessage\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    message: '{{ posted.id }}'\n    team: '{{ posted.teamId }}'\n    channel: '{{ posted.channelId }}'\n    text: Details in the report.",
    },
    sendChatMessage: {
      description: 'Sends a chat message to a person (by email) or to an existing chat.',
      example:
        "- group: teams\n  name: sendChatMessage\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    to: ana@contoso.com\n    text: The contract is signed.\n  destination: sent",
    },
    listChats: {
      description: 'Lists your chats, most recent first, with id, type, topic and members.',
      example: "- group: teams\n  name: listChats\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n  destination: chats",
    },
  },
};
