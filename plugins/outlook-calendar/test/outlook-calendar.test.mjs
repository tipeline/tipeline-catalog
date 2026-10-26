import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const accessToken = 'ms-token';
let fetchMock;

afterEach(() => fetchMock?.restore());

const graphEvent = (extra = {}) => ({
  id: 'E1',
  subject: 'Planning',
  start: { dateTime: '2026-10-28T09:00:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2026-10-28T10:00:00.0000000', timeZone: 'UTC' },
  isAllDay: false,
  location: { displayName: 'Room 2' },
  webLink: 'https://outlook.live.com/calendar/item/E1',
  organizer: { emailAddress: { address: 'me@x.test' } },
  attendees: [{ emailAddress: { address: 'ana@x.test', name: 'Ana' }, status: { response: 'accepted' } }],
  ...extra,
});

test('createEvent sends a local time with its time zone, and asks for UTC back', async () => {
  fetchMock = mockFetch(() => ({ status: 201, json: graphEvent({ onlineMeeting: { joinUrl: 'https://teams/x' } }) }));

  const event = await actions.createEvent({
    accessToken,
    title: 'Planning',
    start: '2026-10-28T10:00',
    end: '2026-10-28T11:00',
    timeZone: 'Europe/Madrid',
    attendees: 'ana@x.test',
    teams: true,
  });

  const [call] = fetchMock.calls;
  assert.equal(call.url.pathname, '/v1.0/me/calendar/events');
  assert.equal(call.headers.prefer, 'outlook.timezone="UTC"');
  const body = call.json();
  assert.deepEqual(body.start, { dateTime: '2026-10-28T10:00:00', timeZone: 'Europe/Madrid' });
  assert.deepEqual(body.end, { dateTime: '2026-10-28T11:00:00', timeZone: 'Europe/Madrid' });
  assert.equal(body.isAllDay, false);
  assert.deepEqual(body.attendees, [{ emailAddress: { address: 'ana@x.test' }, type: 'required' }]);
  assert.equal(body.onlineMeetingProvider, 'teamsForBusiness');
  assert.equal(event.start, '2026-10-28T09:00:00Z');
  assert.equal(event.meetLink, 'https://teams/x');
  assert.equal(event.attendees[0].response, 'accepted');
});

test('a time with an offset is sent as UTC; no end means one hour', async () => {
  fetchMock = mockFetch(() => ({ json: graphEvent() }));
  await actions.createEvent({ accessToken, title: 'x', start: '2026-10-28T10:00:00+02:00' });
  const body = fetchMock.calls[0].json();
  assert.deepEqual(body.start, { dateTime: '2026-10-28T08:00:00', timeZone: 'UTC' });
  assert.deepEqual(body.end, { dateTime: '2026-10-28T09:00:00', timeZone: 'UTC' });
});

test('all-day events run to the midnight after the last day, and read back as days', async () => {
  fetchMock = mockFetch(() => ({
    json: graphEvent({ isAllDay: true, start: { dateTime: '2026-10-28T00:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-10-30T00:00:00.0000000', timeZone: 'UTC' } }),
  }));
  const event = await actions.createEvent({ accessToken, title: 'Trip', start: '2026-10-28', end: '2026-10-29', timeZone: 'UTC' });
  const body = fetchMock.calls[0].json();
  assert.equal(body.isAllDay, true);
  assert.deepEqual(body.start, { dateTime: '2026-10-28T00:00:00', timeZone: 'UTC' });
  assert.deepEqual(body.end, { dateTime: '2026-10-30T00:00:00', timeZone: 'UTC' });
  assert.equal(event.start, '2026-10-28');
  assert.equal(event.end, '2026-10-29');
});

test('listEvents uses calendarView on a calendar found by name, pages, and filters text and declined', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname === '/v1.0/me/calendars') return { json: { value: [{ id: 'C1', name: 'Work' }] } };
    if (call.url.searchParams.get('$skip')) return { json: { value: [graphEvent({ id: 'E3', subject: 'Lunch' })] } };
    return {
      json: {
        value: [graphEvent(), graphEvent({ id: 'E2', responseStatus: { response: 'declined' } })],
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars/C1/calendarView?$skip=2',
      },
    };
  });
  const events = await actions.listEvents({ accessToken, calendarId: 'work', from: '2026-10-28T00:00:00Z', to: '2026-10-28T23:00:00Z', query: 'plan' });
  const view = fetchMock.calls[1];
  assert.equal(view.url.pathname, '/v1.0/me/calendars/C1/calendarView');
  assert.equal(view.url.searchParams.get('startDateTime'), '2026-10-28T00:00:00.000Z');
  assert.deepEqual(events.map((e) => e.id), ['E1']);
});

test('updateEvent sends only what changed, and refuses an empty update', async () => {
  fetchMock = mockFetch(() => ({ json: graphEvent() }));
  await actions.updateEvent({ accessToken, eventId: 'E1', location: 'Room 3', showAs: 'unchanged' });
  assert.equal(fetchMock.calls[0].method, 'PATCH');
  assert.deepEqual(fetchMock.calls[0].json(), { location: { displayName: 'Room 3' } });
  await assert.rejects(actions.updateEvent({ accessToken, eventId: 'E1' }), /nothing to change/);
});

test('deleteEvent deletes quietly, or cancels with a message', async () => {
  fetchMock = mockFetch(() => ({ status: 204 }));
  await actions.deleteEvent({ accessToken, eventId: 'E1' });
  await actions.deleteEvent({ accessToken, eventId: 'E1', notify: true, message: 'Sorry' });
  assert.equal(fetchMock.calls[0].method, 'DELETE');
  assert.equal(fetchMock.calls[1].url.pathname, '/v1.0/me/events/E1/cancel');
  assert.deepEqual(fetchMock.calls[1].json(), { comment: 'Sorry' });
});

test('freeBusy asks getSchedule and keeps only busy items', async () => {
  fetchMock = mockFetch(() => ({
    json: {
      value: [
        {
          scheduleId: 'ana@x.test',
          scheduleItems: [
            { status: 'busy', start: { dateTime: '2026-10-28T09:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-10-28T10:00:00.0000000', timeZone: 'UTC' } },
            { status: 'free', start: { dateTime: 'x' }, end: { dateTime: 'y' } },
          ],
        },
      ],
    },
  }));
  const [ana] = await actions.freeBusy({ accessToken, people: 'ana@x.test', from: '2026-10-28T00:00:00Z', to: '2026-10-28T23:59:00Z' });
  assert.deepEqual(fetchMock.calls[0].json().schedules, ['ana@x.test']);
  assert.deepEqual(ana.busy, [{ start: '2026-10-28T09:00:00Z', end: '2026-10-28T10:00:00Z', status: 'busy' }]);
});
