import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const SID = `AC${'a'.repeat(32)}`;
const creds = { accountSid: SID, authToken: 'secret' };
let fetchMock;

afterEach(() => fetchMock?.restore());

const form = (call) => new URLSearchParams(String(call.body));
const message = { sid: 'SM1', status: 'queued', direction: 'outbound-api', from: '+15005550006', to: '+14155550123', body: 'Hi', num_segments: '1', price: '-0.0079', date_created: 'Sat, 25 Oct 2026 10:00:00 +0000' };

test('sendSms posts form data with Basic auth and normalized numbers', async () => {
  fetchMock = mockFetch(() => ({ status: 201, json: message }));

  const result = await actions.sendSms({ ...creds, from: '+1 (500) 555-0006', to: '1 415 555 0123', body: 'Hi', mediaUrl: 'https://x/a.png, https://x/b.png' });

  const [call] = fetchMock.calls;
  assert.equal(call.url.pathname, `/2010-04-01/Accounts/${SID}/Messages.json`);
  assert.equal(call.headers.authorization, `Basic ${Buffer.from(`${SID}:secret`).toString('base64')}`);
  const body = form(call);
  assert.equal(body.get('From'), '+15005550006');
  assert.equal(body.get('To'), '+14155550123');
  assert.deepEqual(body.getAll('MediaUrl'), ['https://x/a.png', 'https://x/b.png']);
  assert.equal(result.price, 0.0079);
  assert.equal(result.dateCreated, '2026-10-25T10:00:00.000Z');
});

test('sendWhatsApp prefixes both numbers and sends templates as JSON variables', async () => {
  fetchMock = mockFetch(() => ({ status: 201, json: message }));
  await actions.sendWhatsApp({ ...creds, from: '+14155238886', to: 'whatsapp:+34600000000', templateSid: 'HX1', templateVariables: '{"1": "Ana"}' });
  const body = form(fetchMock.calls[0]);
  assert.equal(body.get('From'), 'whatsapp:+14155238886');
  assert.equal(body.get('To'), 'whatsapp:+34600000000');
  assert.equal(body.get('ContentSid'), 'HX1');
  assert.equal(body.get('ContentVariables'), '{"1":"Ana"}');
  assert.equal(body.has('Body'), false);
});

test('an API key SID signs in instead of the account SID', async () => {
  fetchMock = mockFetch(() => ({ status: 201, json: message }));
  await actions.sendSms({ ...creds, apiKeySid: 'SK123', from: '+15005550006', to: '+14155550123', body: 'x' });
  assert.equal(fetchMock.calls[0].headers.authorization, `Basic ${Buffer.from('SK123:secret').toString('base64')}`);
  assert.match(fetchMock.calls[0].url.pathname, new RegExp(SID));
});

test('bad input is refused before any request', async () => {
  await assert.rejects(actions.sendSms({ ...creds, accountSid: 'nope', from: '+1', to: '+1', body: 'x' }), /"accountSid" must be your Account SID/);
  await assert.rejects(actions.sendSms({ ...creds, from: '+15005550006', to: 'call me', body: 'x' }), /"to" must be a phone number/);
  await assert.rejects(actions.sendSms({ ...creds, from: '+15005550006', to: '+14155550123' }), /pass a "body" or a "mediaUrl"/);
});

test('listMessages filters by day and follows next_page_uri', async () => {
  fetchMock = mockFetch((call) =>
    call.url.searchParams.get('Page') === '1'
      ? { json: { messages: [{ ...message, sid: 'SM3' }], next_page_uri: null } }
      : { json: { messages: [message, { ...message, sid: 'SM2' }], next_page_uri: `/2010-04-01/Accounts/${SID}/Messages.json?Page=1&PageToken=x` } }
  );
  const messages = await actions.listMessages({ ...creds, to: '+14155550123', after: '2026-10-01T15:00:00Z' });
  const first = fetchMock.calls[0].url.searchParams;
  assert.equal(first.get('To'), '+14155550123');
  assert.equal(first.get('DateSent>'), '2026-10-01');
  assert.equal(fetchMock.calls[1].url.searchParams.get('PageToken'), 'x');
  assert.deepEqual(messages.map((m) => m.sid), ['SM1', 'SM2', 'SM3']);
});

test('makeCall sends escaped TwiML with voice, language and loop', async () => {
  fetchMock = mockFetch(() => ({ status: 201, json: { sid: 'CA1', status: 'queued', from: '+1', to: '+2' } }));
  await actions.makeCall({ ...creds, from: '+15005550006', to: '+14155550123', text: 'Disk < 5% & rising', voice: 'Polly.Lucia', language: 'es-ES', repeat: 2 });
  assert.equal(
    form(fetchMock.calls[0]).get('Twiml'),
    '<Response><Say voice="Polly.Lucia" language="es-ES" loop="2">Disk &lt; 5% &amp; rising</Say></Response>'
  );
});

test('errors include Twilio\'s code and help link', async () => {
  fetchMock = mockFetch(() => ({ status: 400, json: { code: 21608, message: 'The number is unverified', more_info: 'https://www.twilio.com/docs/errors/21608' } }));
  await assert.rejects(
    actions.sendSms({ ...creds, from: '+15005550006', to: '+14155550123', body: 'x' }),
    /Twilio API error: 400 .*unverified \(code 21608, https:\/\/www\.twilio\.com\/docs\/errors\/21608\)/
  );
});
