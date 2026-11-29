/**
 * Google Calendar plugin — list calendars and events, create, update, and
 * delete events (with optional Google Meet links), and check free/busy
 * times, via the Calendar API v3.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/google-calendar. No npm dependencies — everything
 * runs on Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) first with the
 * https://www.googleapis.com/auth/calendar scope (or calendar.readonly for
 * listing only), then pass its access_token into these actions as
 * `accessToken`.
 *
 * Times: `from`/`to`/`start`/`end` take a day ("2026-10-25"), a local date
 * and time ("2026-10-25T14:30") or a full ISO time with an offset. A day on
 * its own means the whole day, in this computer's time zone: `to:
 * 2026-10-31` includes all of the 31st.
 *
 * Events come back simplified: id, title, start, end, allDay, location,
 * description, status, link, meetLink, organizer and attendees. For an
 * all-day event, `end` is the last day it covers (Google's own API gives
 * the day after).
 *
 * Usage in a task YAML: see plugins/google-calendar/examples/google-calendar-demo.yml
 */

const CALENDAR_URL = 'https://www.googleapis.com/calendar/v3';
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`googlecalendar.${actionName}: "${name}" param is required`);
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

async function calendarFetch(url, accessToken, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });

  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      message = JSON.parse(body).error?.message ?? body;
    } catch {
      // not JSON — keep the raw body
    }
    throw new Error(`Google Calendar API error: ${response.status} ${response.statusText} - ${message}`);
  }

  return response;
}

function calendarPath(calendarId) {
  return `${CALENDAR_URL}/calendars/${encodeURIComponent(calendarId || 'primary')}`;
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

// A day, a local date-time or an ISO time → an RFC 3339 instant. With
// endOfDay, a bare day means the end of that day (the next midnight).
function toInstant(value, { endOfDay = false } = {}) {
  const text = String(value).trim();
  if (DATE_ONLY.test(text)) {
    return new Date(`${endOfDay ? addDays(text, 1) : text}T00:00:00`).toISOString();
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error(`"${value}" is not a date or time`);
  return date.toISOString();
}

// Google wants { date } for all-day events and { dateTime, timeZone } for
// timed ones. An all-day event's end date is exclusive.
function eventTimes({ start, end, allDay, timeZone }) {
  const startText = String(start).trim();
  const choice = String(allDay ?? 'auto');
  const whole = choice === 'auto' || choice === '' ? DATE_ONLY.test(startText) : choice === 'yes' || choice === 'true';
  if (whole) {
    const startDay = startText.slice(0, 10);
    const lastDay = end ? String(end).trim().slice(0, 10) : startDay;
    return { start: { date: startDay }, end: { date: addDays(lastDay, 1) } };
  }
  const startInstant = toInstant(startText);
  const endInstant = end
    ? toInstant(end)
    : new Date(new Date(startInstant).getTime() + 60 * 60 * 1000).toISOString();
  const zone = timeZone ? { timeZone } : {};
  return { start: { dateTime: startInstant, ...zone }, end: { dateTime: endInstant, ...zone } };
}

function simplifyEvent(event) {
  const allDay = Boolean(event.start?.date);
  const meetLink =
    event.hangoutLink ??
    event.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri ??
    '';
  return {
    id: event.id,
    title: event.summary ?? '',
    start: event.start?.dateTime ?? event.start?.date,
    end: allDay ? addDays(event.end.date, -1) : event.end?.dateTime,
    allDay,
    location: event.location ?? '',
    description: event.description ?? '',
    status: event.status,
    link: event.htmlLink,
    meetLink,
    organizer: event.organizer?.email ?? '',
    attendees: (event.attendees ?? []).map((a) => ({
      email: a.email,
      name: a.displayName ?? '',
      response: a.responseStatus,
    })),
  };
}

function eventBody(params, { partial }) {
  const body = {};
  if (params?.title !== undefined && params?.title !== '') body.summary = params.title;
  if (params?.description !== undefined && params?.description !== '') body.description = params.description;
  if (params?.location !== undefined && params?.location !== '') body.location = params.location;
  if (params?.start) {
    Object.assign(body, eventTimes(params));
  } else if (!partial) {
    throw new Error('"start" is required');
  }
  const attendees = parseList(params?.attendees);
  if (attendees.length) body.attendees = attendees.map((email) => ({ email }));
  if (isTrue(params?.meet)) {
    body.conferenceData = {
      createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } },
    };
  }
  return body;
}

function eventQuery(params) {
  return new URLSearchParams({
    sendUpdates: params?.sendUpdates || 'none',
    ...(isTrue(params?.meet) ? { conferenceDataVersion: '1' } : {}),
  });
}

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'OAuth2 access token with the calendar scope, e.g. {{ googleToken.access_token }}.',
  required: true,
};

const CALENDAR_PARAM = {
  name: 'calendarId',
  type: 'string',
  label: 'Calendar',
  description: 'Calendar ID from listCalendars, e.g. a shared calendar\'s address. Empty = your main calendar.',
  default: 'primary',
};

const EVENT_PARAM = { name: 'eventId', type: 'string', label: 'Event ID', required: true };

const SEND_UPDATES_PARAM = {
  name: 'sendUpdates',
  type: 'string',
  label: 'Email guests',
  description: 'none (default), all, or externalOnly (guests outside your organization).',
  enum: ['none', 'all', 'externalOnly'],
  default: 'none',
};

const EVENT_FIELDS = (required) => [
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
  { name: 'description', type: 'string', label: 'Description' },
  { name: 'attendees', type: 'string', label: 'Guests', description: 'Comma-separated email addresses.' },
  { name: 'meet', type: 'boolean', label: 'Add Google Meet', default: false },
  SEND_UPDATES_PARAM,
];

export default {
  group: 'googlecalendar',
  name: 'Google Calendar',
  description: 'Lists, creates, updates and deletes Google Calendar events, and checks free/busy times.',
  author: 'Tipeline',
  version: '1.1.0',
  image: 'image.png',

  actions: {
    async listCalendars(params) {
      const accessToken = requireParam(params, 'accessToken', 'listCalendars');
      const calendars = [];
      let pageToken;
      do {
        const query = new URLSearchParams(pageToken ? { pageToken } : {});
        const page = await (await calendarFetch(`${CALENDAR_URL}/users/me/calendarList?${query}`, accessToken)).json();
        calendars.push(...(page.items ?? []));
        pageToken = page.nextPageToken;
      } while (pageToken);

      return calendars.map((c) => ({
        id: c.id,
        name: c.summaryOverride ?? c.summary,
        primary: Boolean(c.primary),
        accessRole: c.accessRole,
        timeZone: c.timeZone,
        color: c.backgroundColor,
      }));
    },

    async listEvents(params) {
      const accessToken = requireParam(params, 'accessToken', 'listEvents');
      const max = Math.min(Math.max(Number(params?.maxResults) || 250, 1), 2500);
      const from = params?.from || localDay(new Date());
      const to = params?.to || (DATE_ONLY.test(String(from).trim()) ? from : String(from).slice(0, 10));

      const events = [];
      let pageToken;
      do {
        const query = new URLSearchParams({
          timeMin: toInstant(from),
          timeMax: toInstant(to, { endOfDay: true }),
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: String(Math.min(max - events.length, 2500)),
          ...(params?.query ? { q: params.query } : {}),
          ...(pageToken ? { pageToken } : {}),
        });
        const page = await (await calendarFetch(`${calendarPath(params?.calendarId)}/events?${query}`, accessToken)).json();
        events.push(...(page.items ?? []));
        pageToken = page.nextPageToken;
      } while (pageToken && events.length < max);

      const includeDeclined = isTrue(params?.includeDeclined);
      return events
        .slice(0, max)
        .filter((e) => includeDeclined || !e.attendees?.some((a) => a.self && a.responseStatus === 'declined'))
        .map(simplifyEvent);
    },

    async getEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'getEvent');
      const eventId = requireParam(params, 'eventId', 'getEvent');
      const response = await calendarFetch(
        `${calendarPath(params?.calendarId)}/events/${encodeURIComponent(eventId)}`,
        accessToken
      );
      return simplifyEvent(await response.json());
    },

    async createEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'createEvent');
      requireParam(params, 'title', 'createEvent');
      requireParam(params, 'start', 'createEvent');

      const response = await calendarFetch(
        `${calendarPath(params?.calendarId)}/events?${eventQuery(params)}`,
        accessToken,
        { method: 'POST', body: JSON.stringify(eventBody(params, { partial: false })) }
      );
      return simplifyEvent(await response.json());
    },

    async quickAddEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'quickAddEvent');
      const text = requireParam(params, 'text', 'quickAddEvent');
      const query = new URLSearchParams({ text, sendUpdates: params?.sendUpdates || 'none' });
      const response = await calendarFetch(
        `${calendarPath(params?.calendarId)}/events/quickAdd?${query}`,
        accessToken,
        { method: 'POST' }
      );
      return simplifyEvent(await response.json());
    },

    // PATCH — only the fields given change. Guests given here replace the
    // event's guest list.
    async updateEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'updateEvent');
      const eventId = requireParam(params, 'eventId', 'updateEvent');
      const body = eventBody(params, { partial: true });
      if (params?.end && !params?.start) {
        throw new Error('googlecalendar.updateEvent: give "start" too when changing "end"');
      }
      if (Object.keys(body).length === 0) {
        throw new Error('googlecalendar.updateEvent: nothing to change — give at least one field');
      }

      const response = await calendarFetch(
        `${calendarPath(params?.calendarId)}/events/${encodeURIComponent(eventId)}?${eventQuery(params)}`,
        accessToken,
        { method: 'PATCH', body: JSON.stringify(body) }
      );
      return simplifyEvent(await response.json());
    },

    async deleteEvent(params) {
      const accessToken = requireParam(params, 'accessToken', 'deleteEvent');
      const eventId = requireParam(params, 'eventId', 'deleteEvent');
      await calendarFetch(
        `${calendarPath(params?.calendarId)}/events/${encodeURIComponent(eventId)}?sendUpdates=${params?.sendUpdates || 'none'}`,
        accessToken,
        { method: 'DELETE' }
      );
      return { id: eventId, deleted: true };
    },

    async freeBusy(params) {
      const accessToken = requireParam(params, 'accessToken', 'freeBusy');
      const from = requireParam(params, 'from', 'freeBusy');
      const to = params?.to || from;
      const calendars = parseList(params?.calendars);
      const ids = calendars.length ? calendars : ['primary'];

      const response = await calendarFetch(`${CALENDAR_URL}/freeBusy`, accessToken, {
        method: 'POST',
        body: JSON.stringify({
          timeMin: toInstant(from),
          timeMax: toInstant(to, { endOfDay: true }),
          items: ids.map((id) => ({ id })),
          ...(params?.timeZone ? { timeZone: params.timeZone } : {}),
        }),
      });
      const result = await response.json();
      return ids.map((id) => {
        const entry = result.calendars?.[id] ?? {};
        const busy = entry.busy ?? [];
        const failed = Boolean(entry.errors?.length);
        return {
          calendarId: id,
          // Free only when Google could read the calendar and found nothing booked:
          // a calendar it couldn't read also comes back with no busy times.
          available: !failed && busy.length === 0,
          busy,
          ...(entry.errors?.length ? { error: entry.errors.map((e) => e.reason).join(', ') } : {}),
        };
      });
    },
  },

  params: {
    listCalendars: [ACCESS_TOKEN_PARAM],
    listEvents: [
      ACCESS_TOKEN_PARAM,
      CALENDAR_PARAM,
      { name: 'from', type: 'string', label: 'From', description: 'First day or time included. Empty = today.' },
      { name: 'to', type: 'string', label: 'To', description: 'Last day or time included. Empty = the same day as From.' },
      { name: 'query', type: 'string', label: 'Search', description: 'Only events with this text in the title, description, location or guests.' },
      { name: 'maxResults', type: 'number', label: 'Max events', default: 250, min: 1, max: 2500 },
      { name: 'includeDeclined', type: 'boolean', label: 'Include declined', default: false },
    ],
    getEvent: [ACCESS_TOKEN_PARAM, CALENDAR_PARAM, EVENT_PARAM],
    createEvent: [ACCESS_TOKEN_PARAM, CALENDAR_PARAM, ...EVENT_FIELDS(true)],
    quickAddEvent: [
      ACCESS_TOKEN_PARAM,
      CALENDAR_PARAM,
      {
        name: 'text',
        type: 'string',
        label: 'Event',
        description: 'Described in words, as in Google Calendar\'s quick add, e.g. "Lunch with Ana tomorrow 1pm at Café Rojo".',
        required: true,
      },
      SEND_UPDATES_PARAM,
    ],
    updateEvent: [ACCESS_TOKEN_PARAM, CALENDAR_PARAM, EVENT_PARAM, ...EVENT_FIELDS(false)],
    deleteEvent: [ACCESS_TOKEN_PARAM, CALENDAR_PARAM, EVENT_PARAM, SEND_UPDATES_PARAM],
    freeBusy: [
      ACCESS_TOKEN_PARAM,
      {
        name: 'calendars',
        type: 'string',
        label: 'Calendars',
        description: 'Comma-separated calendar IDs or people\'s addresses (in your organization). Empty = your main calendar.',
      },
      { name: 'from', type: 'string', label: 'From', description: 'First day or time.', required: true },
      { name: 'to', type: 'string', label: 'To', description: 'Last day or time included. Empty = the same day.' },
      {
        name: 'timeZone',
        type: 'string',
        label: 'Time zone',
        description: 'IANA name such as "America/Costa_Rica" for the returned busy times. Empty = UTC.',
      },
    ],
  },

  returns: {
    listCalendars: 'array',
    listEvents: 'array',
    getEvent: 'object',
    createEvent: 'object',
    quickAddEvent: 'object',
    updateEvent: 'object',
    deleteEvent: 'object',
    freeBusy: 'array',
  },

  docs: {
    listCalendars: {
      description: "Lists the calendars in the account's calendar list, with their IDs.",
      example:
        "- group: googlecalendar\n  name: listCalendars\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n  destination: calendars",
    },
    listEvents: {
      description:
        'Lists events between two days or times, in start order, with recurring events expanded. Declined events are left out unless asked for.',
      example:
        "- group: googlecalendar\n  name: listEvents\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    from: '2026-10-26'\n    to: '2026-10-30'\n  destination: events",
    },
    getEvent: {
      description: 'Reads one event.',
      example:
        "- group: googlecalendar\n  name: getEvent\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    eventId: '{{ events.first.id }}'\n  destination: event",
    },
    createEvent: {
      description: 'Creates an event, timed or all-day, with optional guests and a Google Meet link.',
      example:
        "- group: googlecalendar\n  name: createEvent\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    title: 'Quarterly review'\n    start: '2026-11-03T10:00'\n    end: '2026-11-03T11:00'\n    attendees: 'ana@example.com'\n    meet: true\n  destination: event",
    },
    quickAddEvent: {
      description: 'Creates an event from a sentence, the way Google Calendar\'s quick add does.',
      example:
        "- group: googlecalendar\n  name: quickAddEvent\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    text: 'Dentist Friday 9am'\n  destination: event",
    },
    updateEvent: {
      description: 'Changes the fields you give and keeps the rest. Guests given replace the guest list.',
      example:
        "- group: googlecalendar\n  name: updateEvent\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    eventId: '{{ event.id }}'\n    location: 'Room 4'",
    },
    deleteEvent: {
      description: 'Deletes an event.',
      example:
        "- group: googlecalendar\n  name: deleteEvent\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    eventId: '{{ event.id }}'",
    },
    freeBusy: {
      description:
        'Checks whether one or more calendars are free between two days or times. Returns one entry per calendar with available (true when nothing is booked and the calendar could be read), the busy times, and error when Google could not read it.',
      example:
        "- group: googlecalendar\n  name: freeBusy\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    calendars: 'primary, ana@example.com'\n    from: '2026-11-03T15:00'\n    to: '2026-11-03T16:00'\n  destination: busy",
    },
  },
};
