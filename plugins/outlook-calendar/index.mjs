/**
 * Outlook Calendar plugin — list calendars and events, create, update and
 * delete events (with optional Teams meeting links), and check free/busy
 * times, via Microsoft Graph v1.0.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/outlook-calendar. No npm dependencies — everything
 * runs on Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) against login.microsoftonline.com
 * first, with the scopes Calendars.ReadWrite, User.Read and offline_access,
 * then pass its access_token into these actions as `accessToken`.
 *
 * Times: `from`/`to`/`start`/`end` take a day ("2026-10-25"), a local date
 * and time ("2026-10-25T14:30") or a full ISO time with an offset. A day on
 * its own means the whole day, in this computer's time zone: `to:
 * 2026-10-31` includes all of the 31st. Times come back in UTC (ISO with Z).
 *
 * Events come back simplified: id, title, start, end, allDay, location,
 * description, status, link, meetLink (Teams), organizer and attendees.
 * For an all-day event, `end` is the last day it covers.
 *
 * Guests: Outlook emails an invitation to every attendee when an event is
 * created or changed; there is no way to add guests silently.
 *
 * Usage in a task YAML: see plugins/outlook-calendar/examples/outlook-calendar-demo.yml
 */

const GRAPH_URL = 'https://graph.microsoft.com/v1.0';
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const EVENT_FIELDS =
  'id,subject,start,end,isAllDay,location,bodyPreview,body,showAs,isCancelled,webLink,onlineMeeting,organizer,attendees,responseStatus';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`outlookcalendar.${actionName}: "${name}" param is required`);
  }
  return value;
}

function isTrue(value) {
  return value === true || value === 'true';
}

function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return String(value)
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function graphFetch(url, accessToken, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url.startsWith('http') ? url : `${GRAPH_URL}${url}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        // Every time Graph returns is in UTC, so results can say "Z".
        Prefer: 'outlook.timezone="UTC"',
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
    return response.status === 202 || response.status === 204 ? null : await response.json();
  }
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function localDay(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function addDays(day, days) {
  const date = new Date(`${day}T00:00:00`);
  date.setDate(date.getDate() + days);
  return localDay(date);
}

// A day, a local date-time or an ISO time → an ISO instant. With endOfDay,
// a bare day means the end of that day (the next midnight).
function toInstant(value, { endOfDay = false } = {}) {
  const text = String(value).trim();
  if (DATE_ONLY.test(text)) {
    return new Date(`${endOfDay ? addDays(text, 1) : text}T00:00:00`).toISOString();
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error(`"${value}" is not a date or time`);
  return date.toISOString();
}

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// "2026-10-25T10:00:00.0000000" (UTC) → "2026-10-25T10:00:00Z"
function fromGraphTime(value) {
  if (!value?.dateTime) return null;
  return `${value.dateTime.replace(/\.\d+$/, '')}${value.timeZone === 'UTC' || !value.timeZone ? 'Z' : ''}`;
}

// Graph takes { dateTime, timeZone }. A time without an offset is local to
// `timeZone` (or this computer's); with an offset it's sent as UTC.
// All-day events run from midnight to the midnight after the last day.
function eventTimes({ start, end, allDay, timeZone }) {
  const startText = String(start).trim();
  const choice = String(allDay ?? 'auto');
  const whole = choice === 'auto' || choice === '' ? DATE_ONLY.test(startText) : choice === 'yes' || choice === 'true';
  const zone = timeZone || localZone();
  if (whole) {
    const startDay = startText.slice(0, 10);
    const lastDay = end ? String(end).trim().slice(0, 10) : startDay;
    return {
      isAllDay: true,
      start: { dateTime: `${startDay}T00:00:00`, timeZone: zone },
      end: { dateTime: `${addDays(lastDay, 1)}T00:00:00`, timeZone: zone },
    };
  }
  const hasOffset = (text) => /([zZ]|[+-]\d{2}:?\d{2})$/.test(text);
  const toGraph = (text) =>
    hasOffset(text) || !timeZone
      ? { dateTime: toInstant(text).replace(/\.\d+Z$/, '').replace(/Z$/, ''), timeZone: 'UTC' }
      : { dateTime: text.length === 16 ? `${text}:00` : text, timeZone };
  const startTime = toGraph(startText);
  const endTime = end ? toGraph(String(end).trim()) : toGraph(new Date(new Date(toInstant(startText)).getTime() + 3600000).toISOString());
  return { isAllDay: false, start: startTime, end: endTime };
}

function simplifyEvent(event) {
  const allDay = Boolean(event.isAllDay);
  const start = fromGraphTime(event.start);
  const end = fromGraphTime(event.end);
  return {
    id: event.id,
    title: event.subject ?? '',
    start: allDay ? start?.slice(0, 10) : start,
    end: allDay ? addDays(end.slice(0, 10), -1) : end,
    allDay,
    location: event.location?.displayName ?? '',
    description: event.bodyPreview ?? '',
    status: event.isCancelled ? 'cancelled' : (event.showAs ?? 'busy'),
    link: event.webLink ?? null,
    meetLink: event.onlineMeeting?.joinUrl ?? '',
    organizer: event.organizer?.emailAddress?.address ?? '',
    attendees: (event.attendees ?? []).map((a) => ({
      email: a.emailAddress?.address,
      name: a.emailAddress?.name ?? '',
      response: a.status?.response ?? 'none',
    })),
  };
}

function eventBody(params, { partial }) {
  const body = {};
  if (params?.title !== undefined && params?.title !== '') body.subject = params.title;
  if (params?.description !== undefined && params?.description !== '') body.body = { contentType: 'Text', content: String(params.description) };
  if (params?.location !== undefined && params?.location !== '') body.location = { displayName: String(params.location) };
  if (params?.start) {
    Object.assign(body, eventTimes(params));
  } else if (!partial) {
    throw new Error('"start" is required');
  }
  const attendees = parseList(params?.attendees);
  if (attendees.length) body.attendees = attendees.map((address) => ({ emailAddress: { address }, type: 'required' }));
  if (isTrue(params?.teams)) {
    body.isOnlineMeeting = true;
    body.onlineMeetingProvider = 'teamsForBusiness';
  }
  if (params?.showAs && params.showAs !== 'unchanged') body.showAs = params.showAs;
  return body;
}

// "primary"/empty → the default calendar; an id or a calendar's name otherwise.
async function calendarPath(value, accessToken, actionName) {
  const text = String(value ?? '').trim();
  if (!text || text === 'primary') return '/me/calendar';
  if (text.length > 60 && !/\s/.test(text)) return `/me/calendars/${encodeURIComponent(text)}`;
  const { value: calendars } = await graphFetch('/me/calendars?$select=id,name&$top=100', accessToken);
  const found = calendars.find((c) => c.name.toLowerCase() === text.toLowerCase());
  if (!found) {
    throw new Error(`outlookcalendar.${actionName}: no calendar named "${text}" (calendars: ${calendars.map((c) => c.name).join(', ')})`);
  }
  return `/me/calendars/${encodeURIComponent(found.id)}`;
}

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'Microsoft OAuth2 access token with Calendars.ReadWrite, e.g. {{ microsoftToken.access_token }}.',
  required: true,
};

const CALENDAR_PARAM = {
  name: 'calendarId',
  type: 'string',
  label: 'Calendar',
  description: 'A calendar\'s name or id from listCalendars. Empty = your main calendar.',
  default: 'primary',
};

const EVENT_PARAM = { name: 'eventId', type: 'string', label: 'Event ID', description: 'e.g. {{ event.id }}.', required: true };

const EVENT_FIELD_PARAMS = (required) => [
  { name: 'title', type: 'string', label: 'Title', required },
  {
    name: 'start',
    type: 'string',
    label: 'Start',
    description: 'A day ("2026-10-25") for an all-day event, or a time ("2026-10-25T14:30").',
    required,
  },
  {
    name: 'end',
    type: 'string',
    label: 'End',
    description: 'Empty = one hour after a timed start, or the same day for an all-day event. For all-day events, the last day included.',
  },
  {
    name: 'allDay',
    type: 'string',
    label: 'All day',
    description: 'auto (default): all day when Start is a day without a time.',
    enum: ['auto', 'yes', 'no'],
    default: 'auto',
  },
  {
    name: 'timeZone',
    type: 'string',
    label: 'Time zone',
    description: 'IANA name such as "America/Costa_Rica", for times without an offset. Empty = this computer\'s.',
  },
  { name: 'location', type: 'string', label: 'Location' },
  { name: 'description', type: 'string', component: 'textarea', label: 'Description' },
  { name: 'attendees', type: 'string', label: 'Guests', description: 'Comma-separated email addresses. Outlook emails each one an invitation.' },
  { name: 'teams', type: 'boolean', label: 'Add Teams meeting', description: 'Work or school accounts.', default: false },
  { name: 'showAs', type: 'string', label: 'Show as', enum: ['unchanged', 'busy', 'free', 'tentative', 'oof', 'workingElsewhere'], default: 'unchanged' },
];

export default {
  group: 'outlookcalendar',
  name: 'Outlook Calendar',
  description: 'Lists, creates, updates and deletes Outlook Calendar events (with Teams links), and checks free/busy times.',
  author: 'Tipeline',
  version: '1.0.0',
  image: 'image.png',

  actions: {
    async listCalendars(params) {
      const accessToken = requireParam(params, 'accessToken', 'listCalendars');
      const { value } = await graphFetch('/me/calendars?$top=100', accessToken);
      return value.map((c) => ({
        id: c.id,
        name: c.name,
        primary: Boolean(c.isDefaultCalendar),
        canEdit: Boolean(c.canEdit),
        owner: c.owner?.address ?? null,
        color: c.hexColor || c.color,
      }));
    },

    // calendarView expands recurring events into their occurrences.
    async listEvents(params) {
      const accessToken = requireParam(params, 'accessToken', 'listEvents');
      const max = Math.min(Math.max(Number(params?.maxResults) || 250, 1), 2500);
      const from = params?.from || localDay(new Date());
      const to = params?.to || (DATE_ONLY.test(String(from).trim()) ? from : String(from).slice(0, 10));
      const base = await calendarPath(params?.calendarId, accessToken, 'listEvents');
      const query = new URLSearchParams({
        startDateTime: toInstant(from),
        endDateTime: toInstant(to, { endOfDay: true }),
        $select: EVENT_FIELDS,
        $orderby: 'start/dateTime',
        $top: String(Math.min(max, 100)),
      });

      const events = [];
      let url = `${base}/calendarView?${query}`;
      while (url && events.length < max) {
        const page = await graphFetch(url, accessToken);
        events.push(...page.value);
        url = page['@odata.nextLink'];
      }
      const wanted = String(params?.query ?? '').toLowerCase();
      const includeDeclined = isTrue(params?.includeDeclined);
      return events
        .slice(0, max)
        .filter((e) => includeDeclined || e.responseStatus?.response !== 'declined')
        .filter((e) => !wanted || `${e.subject} ${e.location?.displayName ?? ''} ${e.bodyPreview ?? ''}`.toLowerCase().includes(wanted))
        .map(simplifyEvent);
    },

    async getEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'getEvent');
      const eventId = requireParam(params, 'eventId', 'getEvent');
      return simplifyEvent(await graphFetch(`/me/events/${encodeURIComponent(eventId)}?$select=${EVENT_FIELDS}`, accessToken));
    },

    async createEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'createEvent');
      requireParam(params, 'title', 'createEvent');
      requireParam(params, 'start', 'createEvent');
      const base = await calendarPath(params?.calendarId, accessToken, 'createEvent');
      const event = await graphFetch(`${base}/events`, accessToken, { method: 'POST', body: JSON.stringify(eventBody(params, { partial: false })) });
      return simplifyEvent(event);
    },

    async updateEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'updateEvent');
      const eventId = requireParam(params, 'eventId', 'updateEvent');
      const body = eventBody(params, { partial: true });
      if (Object.keys(body).length === 0) {
        throw new Error('outlookcalendar.updateEvent: nothing to change — pass a title, start, location, description, guests or Teams');
      }
      return simplifyEvent(await graphFetch(`/me/events/${encodeURIComponent(eventId)}`, accessToken, { method: 'PATCH', body: JSON.stringify(body) }));
    },

    // With "notify" on and guests invited, cancels the meeting with a
    // message to them; otherwise just deletes it.
    async deleteEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'deleteEvent');
      const eventId = encodeURIComponent(requireParam(params, 'eventId', 'deleteEvent'));
      if (isTrue(params?.notify)) {
        await graphFetch(`/me/events/${eventId}/cancel`, accessToken, { method: 'POST', body: JSON.stringify({ comment: String(params?.message ?? '') }) });
      } else {
        await graphFetch(`/me/events/${eventId}`, accessToken, { method: 'DELETE' });
      }
      return { deleted: true, id: decodeURIComponent(eventId) };
    },

    // Busy times of people in your organization (or your own), from their
    // calendars. Work or school accounts only.
    async freeBusy(params) {
      const accessToken = requireParam(params, 'accessToken', 'freeBusy');
      const from = requireParam(params, 'from', 'freeBusy');
      const to = params?.to || (DATE_ONLY.test(String(from).trim()) ? from : String(from).slice(0, 10));
      let people = parseList(params?.people);
      if (!people.length) {
        const me = await graphFetch('/me?$select=mail,userPrincipalName', accessToken);
        people = [me.mail ?? me.userPrincipalName];
      }
      const utc = (v, o) => ({ dateTime: toInstant(v, o).replace(/\.\d+Z$/, ''), timeZone: 'UTC' });
      const { value } = await graphFetch('/me/calendar/getSchedule', accessToken, {
        method: 'POST',
        body: JSON.stringify({ schedules: people, startTime: utc(from), endTime: utc(to, { endOfDay: true }), availabilityViewInterval: 30 }),
      });
      return value.map((s) => ({
        person: s.scheduleId,
        error: s.error?.message ?? null,
        busy: (s.scheduleItems ?? [])
          .filter((i) => i.status !== 'free')
          .map((i) => ({ start: fromGraphTime(i.start), end: fromGraphTime(i.end), status: i.status })),
      }));
    },
  },

  params: {
    listCalendars: [ACCESS_TOKEN_PARAM],
    listEvents: [
      ACCESS_TOKEN_PARAM,
      CALENDAR_PARAM,
      { name: 'from', type: 'string', label: 'From', description: 'A day or time. Empty = today.' },
      { name: 'to', type: 'string', label: 'To', description: 'A day (included) or time. Empty = the same day as From.' },
      { name: 'query', type: 'string', label: 'Text', description: 'Only events whose title, location or description contain this.' },
      { name: 'maxResults', type: 'number', label: 'Max events', default: 250, min: 1, max: 2500 },
      { name: 'includeDeclined', type: 'boolean', label: 'Include declined', default: false },
    ],
    getEvent: [ACCESS_TOKEN_PARAM, EVENT_PARAM],
    createEvent: [ACCESS_TOKEN_PARAM, CALENDAR_PARAM, ...EVENT_FIELD_PARAMS(true)],
    updateEvent: [ACCESS_TOKEN_PARAM, EVENT_PARAM, ...EVENT_FIELD_PARAMS(false)],
    deleteEvent: [
      ACCESS_TOKEN_PARAM,
      EVENT_PARAM,
      { name: 'notify', type: 'boolean', label: 'Tell guests', description: 'On: sends guests a cancellation. Off (default): deletes it quietly.', default: false },
      { name: 'message', type: 'string', label: 'Cancellation message' },
    ],
    freeBusy: [
      ACCESS_TOKEN_PARAM,
      { name: 'people', type: 'string', label: 'People', description: 'Comma-separated emails in your organization. Empty = you.' },
      { name: 'from', type: 'string', label: 'From', description: 'A day or time.', required: true },
      { name: 'to', type: 'string', label: 'To', description: 'A day (included) or time. Empty = the same day.' },
    ],
  },

  returns: {
    listCalendars: 'array',
    listEvents: 'array',
    getEvent: 'object',
    createEvent: 'object',
    updateEvent: 'object',
    deleteEvent: 'object',
    freeBusy: 'array',
  },

  docs: {
    listCalendars: {
      description: 'Lists your calendars with id, name, whether it is the main one, and whether you can edit it.',
      example:
        "- group: outlookcalendar\n  name: listCalendars\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n  destination: calendars",
    },
    listEvents: {
      description: 'Lists events between two days or times (recurring ones as single occurrences), in start order.',
      example:
        "- group: outlookcalendar\n  name: listEvents\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    from: '2026-10-27'\n    to: '2026-10-31'\n  destination: events",
    },
    getEvent: {
      description: 'Returns one event.',
      example:
        "- group: outlookcalendar\n  name: getEvent\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    eventId: '{{ event.id }}'\n  destination: event",
    },
    createEvent: {
      description: 'Creates a timed or all-day event, optionally with guests and a Teams meeting. Returns the event with its link.',
      example:
        "- group: outlookcalendar\n  name: createEvent\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    title: Planning\n    start: '2026-10-28T10:00'\n    end: '2026-10-28T11:00'\n    timeZone: Europe/Madrid\n  destination: event",
    },
    updateEvent: {
      description: 'Changes an event. Only the fields you fill in change.',
      example:
        "- group: outlookcalendar\n  name: updateEvent\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    eventId: '{{ event.id }}'\n    location: Room 2",
    },
    deleteEvent: {
      description: 'Deletes an event, or cancels it with a message to the guests.',
      example:
        "- group: outlookcalendar\n  name: deleteEvent\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    eventId: '{{ event.id }}'",
    },
    freeBusy: {
      description: "Returns each person's busy times between two days (work or school accounts).",
      example:
        "- group: outlookcalendar\n  name: freeBusy\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    people: ana@contoso.com, bo@contoso.com\n    from: '2026-10-28'\n  destination: busy",
    },
  },
};
