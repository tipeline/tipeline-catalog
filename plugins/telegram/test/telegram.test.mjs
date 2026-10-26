import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const botToken = '123:ABC';
let fetchMock;

afterEach(() => fetchMock?.restore());

const sentMessage = {
  message_id: 7,
  date: 1761400000,
  text: 'Hi',
  chat: { id: 42, type: 'private', first_name: 'Ana' },
  from: { id: 1, is_bot: true, first_name: 'Tip', username: 'tip_bot' },
};

test('sendMessage posts JSON with formatting and one row of buttons', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: sentMessage } }));

  const result = await actions.sendMessage({
    botToken: `bot${botToken}`,
    chatId: '42',
    text: 'Hi',
    parseMode: 'HTML',
    buttons: '[{"text": "Open", "url": "https://x.test"}, {"text": "Yes", "data": "yes"}, {"text": "No"}]',
    silent: 'true',
    replyTo: 3,
  });

  const [call] = fetchMock.calls;
  assert.equal(call.url.href, 'https://api.telegram.org/bot123:ABC/sendMessage');
  assert.deepEqual(call.json(), {
    chat_id: '42',
    text: 'Hi',
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Open', url: 'https://x.test' },
          { text: 'Yes', callback_data: 'yes' },
          { text: 'No', callback_data: 'No' },
        ],
      ],
    },
    disable_notification: true,
    reply_parameters: { message_id: 3, allow_sending_without_reply: true },
  });
  assert.equal(result.messageId, 7);
  assert.equal(result.chatId, 42);
  assert.equal(result.date, new Date(1761400000 * 1000).toISOString());
  assert.equal(result.from.username, 'tip_bot');
});

test('parseMode none is left out; rows of buttons stay rows', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: sentMessage } }));
  await actions.sendMessage({ botToken, chatId: 1, text: 'x', parseMode: 'none', buttons: [[{ text: 'A' }], [{ text: 'B' }]] });
  const body = fetchMock.calls[0].json();
  assert.equal(body.parse_mode, undefined);
  assert.equal(body.reply_markup.inline_keyboard.length, 2);
});

test('sendPhoto uploads a local file as multipart, relative to the workflow file', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'pic.png'), Buffer.from([137, 80, 78, 71]));
  fetchMock = mockFetch(() => ({ json: { ok: true, result: { ...sentMessage, photo: [{ file_id: 'small' }, { file_id: 'big' }] } } }));

  const result = await actions.sendPhoto(
    { botToken, chatId: '42', photo: 'pic.png', caption: 'Look' },
    { getFilePath: () => path.join(dir, 'flow.yml') }
  );

  const form = fetchMock.calls[0].body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get('chat_id'), '42');
  assert.equal(form.get('caption'), 'Look');
  assert.equal(form.get('photo').name, 'pic.png');
  assert.equal(form.get('photo').type, 'image/png');
  assert.equal(result.photoFileId, 'big');
});

test('sendDocument passes URLs and file_ids as strings, and uploads data: URIs', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: sentMessage } }));

  await actions.sendDocument({ botToken, chatId: 1, document: 'https://x.test/a.pdf' });
  assert.equal(fetchMock.calls[0].json().document, 'https://x.test/a.pdf');

  await actions.sendDocument({ botToken, chatId: 1, document: 'BQACAgIAAxkBAAIB' });
  assert.equal(fetchMock.calls[1].json().document, 'BQACAgIAAxkBAAIB');

  await actions.sendDocument({ botToken, chatId: 1, document: 'data:text/plain;base64,aGk=', filename: 'hi.txt' });
  const file = fetchMock.calls[2].body.get('document');
  assert.equal(file.name, 'hi.txt');
  assert.equal(await file.text(), 'hi');
});

test('sendDocument says so when a path does not exist', async () => {
  await assert.rejects(
    actions.sendDocument({ botToken, chatId: 1, document: './missing.pdf' }),
    /telegram\.sendDocument: file not found/
  );
});

test('editMessage edits the caption when asked', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: sentMessage } }));
  await actions.editMessage({ botToken, chatId: 42, messageId: '7', text: 'New', caption: true });
  const [call] = fetchMock.calls;
  assert.match(call.url.pathname, /editMessageCaption$/);
  assert.deepEqual(call.json(), { chat_id: 42, message_id: 7, caption: 'New' });
});

test('getUpdates simplifies updates and confirms them with the next offset', async () => {
  fetchMock = mockFetch((call) =>
    call.json().offset
      ? { json: { ok: true, result: [] } }
      : {
          json: {
            ok: true,
            result: [
              { update_id: 10, message: { ...sentMessage, from: { id: 5, first_name: 'Ana', last_name: 'B' } } },
              {
                update_id: 11,
                callback_query: { id: 'cb1', data: 'yes', from: { id: 5, first_name: 'Ana' }, message: sentMessage },
              },
              { update_id: 12, poll: { id: 'p' } },
            ],
          },
        }
  );

  const result = await actions.getUpdates({ botToken });

  assert.equal(result.count, 3);
  assert.equal(result.nextOffset, 13);
  assert.equal(result.updates[0].type, 'message');
  assert.equal(result.updates[0].from.name, 'Ana B');
  assert.equal(result.updates[1].data, 'yes');
  assert.equal(result.updates[1].from.id, 5);
  assert.deepEqual(result.updates[2].raw, { id: 'p' });
  assert.equal(fetchMock.calls.length, 2);
  assert.deepEqual(fetchMock.calls[1].json(), { offset: 13, limit: 1, timeout: 0 });
});

test('getUpdates with markAsRead off makes one call', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: [{ update_id: 1, message: sentMessage }] } }));
  await actions.getUpdates({ botToken, markAsRead: 'false' });
  assert.equal(fetchMock.calls.length, 1);
});

test('API errors carry Telegram\'s description', async () => {
  fetchMock = mockFetch(() => ({ status: 400, json: { ok: false, description: 'Bad Request: chat not found' } }));
  await assert.rejects(
    actions.sendMessage({ botToken, chatId: 1, text: 'x' }),
    /Telegram Bot API error: 400 .*chat not found/
  );
  fetchMock.restore();
  fetchMock = mockFetch(() => ({ status: 404, json: { ok: false, description: 'Not Found' } }));
  await assert.rejects(actions.getMe({ botToken }), /check the bot token/);
});

test('missing params name the action and param', async () => {
  await assert.rejects(actions.sendMessage({ botToken, chatId: 1 }), /telegram\.sendMessage: "text" param is required/);
});
