import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'test-token';
let fetchMock;

afterEach(() => fetchMock?.restore());

const localMidnight = (day) => new Date(`${day}T00:00:00`).toISOString();

test('listEvents covers whole local days and expands recurring events', async () => {
  fetchMock = mockFetch(() => ({ json: { items: [] } }));
  await actions.listEvents({ accessToken: token, from: '2026-10-26', to: '2026-10-30' });

  const { searchParams, pathname } = fetchMock.calls[0].url;
  assert.equal(pathname, '/calendar/v3/calendars/primary/events');
  assert.equal(searchParams.get('timeMin'), localMidnight('2026-10-26'));
  assert.equal(searchParams.get('timeMax'), localMidnight('2026-10-31'));
  assert.equal(searchParams.get('singleEvents'), 'true');
  assert.equal(searchParams.get('orderBy'), 'startTime');
});

test('listEvents with only "from" covers that one day', async () => {
  fetchMock = mockFetch(() => ({ json: { items: [] } }));
  await actions.listEvents({ accessToken: token, calendarId: 'team@group.calendar.google.com', from: '2026-12-31' });
  const { searchParams, pathname } = fetchMock.calls[0].url;
  assert.equal(decodeURIComponent(pathname), '/calendar/v3/calendars/team@group.calendar.google.com/events');
  assert.equal(searchParams.get('timeMin'), localMidnight('2026-12-31'));
  assert.equal(searchParams.get('timeMax'), localMidnight('2027-01-01'));
});

test('listEvents simplifies events, gives all-day events their last day, and drops declined ones', async () => {
  fetchMock = mockFetch(() => ({
    json: {
      items: [
        {
          id: 'e1',
          summary: 'Offsite',
          start: { date: '2026-10-26' },
          end: { date: '2026-10-28' },
          htmlLink: 'https://calendar.google.com/e1',
        },
        {
          id: 'e2',
          summary: 'Standup',
          start: { dateTime: '2026-10-26T09:00:00-06:00' },
          end: { dateTime: '2026-10-26T09:15:00-06:00' },
          hangoutLink: 'https://meet.google.com/abc',
          attendees: [{ email: 'ana@example.com', displayName: 'Ana', responseStatus: 'accepted' }],
        },
        {
          id: 'e3',
          summary: 'Declined',
          start: { dateTime: '2026-10-26T10:00:00Z' },
          end: { dateTime: '2026-10-26T11:00:00Z' },
          attendees: [{ email: 'me@example.com', self: true, responseStatus: 'declined' }],
        },
      ],
    },
  }));

  const events = await actions.listEvents({ accessToken: token, from: '2026-10-26' });

  assert.deepEqual(events.map((e) => e.id), ['e1', 'e2']);
  assert.equal(events[0].allDay, true);
  assert.equal(events[0].end, '2026-10-27');
  assert.equal(events[1].meetLink, 'https://meet.google.com/abc');
  assert.deepEqual(events[1].attendees, [{ email: 'ana@example.com', name: 'Ana', response: 'accepted' }]);
});

test('createEvent: a day makes an all-day event whose end is exclusive', async () => {
  fetchMock = mockFetch((call) => ({ json: { id: 'n', ...call.json() } }));
  const event = await actions.createEvent({ accessToken: token, title: 'Holiday', start: '2026-12-24', end: '2026-12-26' });

  const body = fetchMock.calls[0].json();
  assert.deepEqual(body.start, { date: '2026-12-24' });
  assert.deepEqual(body.end, { date: '2026-12-27' });
  assert.equal(event.end, '2026-12-26');
});

test('createEvent: a time without an end lasts an hour; meet asks for a conference', async () => {
  fetchMock = mockFetch((call) => ({ json: { id: 'n', ...call.json() } }));
  await actions.createEvent({
    accessToken: token,
    title: 'Review',
    start: '2026-11-03T10:00',
    attendees: 'ana@example.com, bo@example.com',
    meet: true,
    sendUpdates: 'all',
  });

  const call = fetchMock.calls[0];
  const body = call.json();
  assert.equal(body.start.dateTime, new Date('2026-11-03T10:00').toISOString());
  assert.equal(body.end.dateTime, new Date('2026-11-03T11:00').toISOString());
  assert.deepEqual(body.attendees, [{ email: 'ana@example.com' }, { email: 'bo@example.com' }]);
  assert.equal(body.conferenceData.createRequest.conferenceSolutionKey.type, 'hangoutsMeet');
  assert.equal(call.url.searchParams.get('conferenceDataVersion'), '1');
  assert.equal(call.url.searchParams.get('sendUpdates'), 'all');
});

test('createEvent: allDay "no" keeps a bare day as a timed event', async () => {
  fetchMock = mockFetch((call) => ({ json: { id: 'n', ...call.json() } }));
  await actions.createEvent({ accessToken: token, title: 'x', start: '2026-11-03', allDay: 'no' });
  assert.equal(fetchMock.calls[0].json().start.dateTime, localMidnight('2026-11-03'));
});

test('updateEvent sends only the fields given', async () => {
  fetchMock = mockFetch(() => ({ json: { id: 'e1', start: { date: '2026-10-26' }, end: { date: '2026-10-27' } } }));
  await actions.updateEvent({ accessToken: token, eventId: 'e1', location: 'Room 4', allDay: 'auto', meet: false });
  assert.equal(fetchMock.calls[0].method, 'PATCH');
  assert.deepEqual(fetchMock.calls[0].json(), { location: 'Room 4' });

  await assert.rejects(actions.updateEvent({ accessToken: token, eventId: 'e1' }), /nothing to change/);
  await assert.rejects(actions.updateEvent({ accessToken: token, eventId: 'e1', end: '2026-10-27' }), /give "start" too/);
});

test('freeBusy returns busy times per calendar, with errors', async () => {
  fetchMock = mockFetch(() => ({
    json: {
      calendars: {
        primary: { busy: [{ start: '2026-11-03T15:00:00Z', end: '2026-11-03T16:00:00Z' }] },
        'ana@example.com': { errors: [{ reason: 'notFound' }] },
      },
    },
  }));
  const result = await actions.freeBusy({ accessToken: token, calendars: 'primary, ana@example.com', from: '2026-11-03' });
  assert.deepEqual(fetchMock.calls[0].json().items, [{ id: 'primary' }, { id: 'ana@example.com' }]);
  assert.equal(fetchMock.calls[0].json().timeZone, undefined);
  assert.equal(result[0].busy.length, 1);
  assert.equal(result[0].available, false);
  assert.equal(result[1].error, 'notFound');
  assert.equal(result[1].available, false, 'an unreadable calendar is never reported free');
});

test('freeBusy reports a free calendar as available and passes the time zone', async () => {
  fetchMock = mockFetch(() => ({ json: { calendars: { primary: { busy: [] } } } }));
  const result = await actions.freeBusy({
    accessToken: token,
    from: '2026-11-03T15:00',
    to: '2026-11-03T16:00',
    timeZone: 'America/Costa_Rica',
  });
  assert.equal(fetchMock.calls[0].json().timeZone, 'America/Costa_Rica');
  assert.deepEqual(result, [{ calendarId: 'primary', available: true, busy: [] }]);
});
