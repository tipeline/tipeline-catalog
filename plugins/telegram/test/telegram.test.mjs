import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, pluginDirOf, runUnderFileGrants, tempDir } from '../../../scripts/test-helpers.mjs';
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

test('sendVideo and sendAudio share the send options and add their own fields', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: { ...sentMessage, video: { file_id: 'vid' } } } }));

  const result = await actions.sendVideo({ botToken, chatId: 1, video: 'https://x.test/a.mp4', caption: 'Watch', silent: true });
  assert.match(fetchMock.calls[0].url.pathname, /sendVideo$/);
  assert.deepEqual(fetchMock.calls[0].json(), {
    chat_id: 1,
    video: 'https://x.test/a.mp4',
    caption: 'Watch',
    supports_streaming: true,
    disable_notification: true,
  });
  assert.equal(result.videoFileId, 'vid');

  await actions.sendAudio({ botToken, chatId: 1, audio: 'AUDIOFILEID', title: 'Ep 1', performer: 'Tip' });
  assert.deepEqual(fetchMock.calls[1].json(), { chat_id: 1, audio: 'AUDIOFILEID', title: 'Ep 1', performer: 'Tip' });
});

test('sendSticker leaves the caption out; sendAnimation uploads a local GIF', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'loop.gif'), 'GIF89a');
  fetchMock = mockFetch(() => ({ json: { ok: true, result: sentMessage } }));

  await actions.sendSticker({ botToken, chatId: 1, sticker: 'CAACAgIAAxkB', caption: 'ignored' });
  assert.deepEqual(fetchMock.calls[0].json(), { chat_id: 1, sticker: 'CAACAgIAAxkB' });

  await actions.sendAnimation({ botToken, chatId: 1, animation: 'loop.gif' }, { getFilePath: () => path.join(dir, 'f.yml') });
  const file = fetchMock.calls[1].body.get('animation');
  assert.equal(file.name, 'loop.gif');
  assert.equal(file.type, 'image/gif');
});

test('sendMediaGroup guesses types, attaches uploads and puts the caption on the first item', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.jpg'), 'jpg');
  fetchMock = mockFetch(() => ({
    json: { ok: true, result: [{ ...sentMessage, message_id: 1, media_group_id: 'g' }, { ...sentMessage, message_id: 2 }] },
  }));

  const result = await actions.sendMediaGroup(
    { botToken, chatId: 1, media: 'a.jpg\nhttps://x.test/b.mp4?x=1', caption: '<b>Album</b>', parseMode: 'HTML', silent: true },
    { getFilePath: () => path.join(dir, 'f.yml') }
  );

  const form = fetchMock.calls[0].body;
  assert.ok(form instanceof FormData);
  assert.deepEqual(JSON.parse(form.get('media')), [
    { type: 'photo', media: 'attach://file0', caption: '<b>Album</b>', parse_mode: 'HTML' },
    { type: 'video', media: 'https://x.test/b.mp4?x=1' },
  ]);
  assert.equal(form.get('file0').name, 'a.jpg');
  assert.equal(form.get('disable_notification'), 'true');
  assert.equal(form.get('reply_markup'), null);
  assert.deepEqual(result.map((m) => m.messageId), [1, 2]);
  assert.equal(result[0].mediaGroupId, 'g');
});

test('sendMediaGroup takes JSON items with their own type and caption, as plain JSON', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: [] } }));
  await actions.sendMediaGroup({
    botToken,
    chatId: 1,
    media: '[{"media": "FILEID1", "type": "document", "caption": "One"}, {"url": "https://x.test/r.pdf"}]',
  });
  assert.deepEqual(fetchMock.calls[0].json().media, [
    { type: 'document', media: 'FILEID1', caption: 'One' },
    { type: 'document', media: 'https://x.test/r.pdf' },
  ]);
});

test('sendMediaGroup needs 2 to 10 files', async () => {
  await assert.rejects(
    actions.sendMediaGroup({ botToken, chatId: 1, media: ['https://x.test/a.jpg'] }),
    /needs 2 to 10 files, got 1/
  );
});

test('sendLocation sends numbers and rejects text', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: { ...sentMessage, location: { latitude: 9.9, longitude: -84 } } } }));
  const result = await actions.sendLocation({ botToken, chatId: 1, latitude: '9.9', longitude: -84 });
  assert.deepEqual(fetchMock.calls[0].json(), { chat_id: 1, latitude: 9.9, longitude: -84 });
  assert.deepEqual(result.location, { latitude: 9.9, longitude: -84 });
  await assert.rejects(actions.sendLocation({ botToken, chatId: 1, latitude: 'north', longitude: 1 }), /must be numbers/);
});

test('sendChatAction defaults to typing', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: true } }));
  const result = await actions.sendChatAction({ botToken, chatId: 1 });
  assert.deepEqual(fetchMock.calls[0].json(), { chat_id: 1, action: 'typing' });
  assert.equal(result.action, 'typing');
});

test('pinMessage and unpinMessage pick the right method', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: true } }));

  await actions.pinMessage({ botToken, chatId: 1, messageId: '7', silent: 'true' });
  assert.match(fetchMock.calls[0].url.pathname, /pinChatMessage$/);
  assert.deepEqual(fetchMock.calls[0].json(), { chat_id: 1, message_id: 7, disable_notification: true });

  await actions.unpinMessage({ botToken, chatId: 1 });
  assert.match(fetchMock.calls[1].url.pathname, /unpinChatMessage$/);
  assert.deepEqual(fetchMock.calls[1].json(), { chat_id: 1 });

  const all = await actions.unpinMessage({ botToken, chatId: 1, messageId: 7, all: true });
  assert.match(fetchMock.calls[2].url.pathname, /unpinAllChatMessages$/);
  assert.equal(all.all, true);
});

test('answerCallback sends the notice and pop-up switch', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: true } }));
  await actions.answerCallback({ botToken, callbackId: 'cb1', text: 'Done', showAlert: 'true' });
  assert.match(fetchMock.calls[0].url.pathname, /answerCallbackQuery$/);
  assert.deepEqual(fetchMock.calls[0].json(), { callback_query_id: 'cb1', text: 'Done', show_alert: true });
  await assert.rejects(actions.answerCallback({ botToken }), /"callbackId" param is required/);
});

test('getFile downloads into a folder, refuses to overwrite, and returns a data: URI without a path', async () => {
  const dir = tempDir();
  fetchMock = mockFetch((call) =>
    call.url.pathname.startsWith('/file/')
      ? { body: 'hello' }
      : { json: { ok: true, result: { file_id: 'F', file_path: 'documents/file_3.txt', file_size: 5 } } }
  );
  const task = { getFilePath: () => path.join(dir, 'f.yml') };

  const saved = await actions.getFile({ botToken, fileId: 'F', path: 'inbox/' }, task);
  assert.equal(fetchMock.calls[1].url.href, 'https://api.telegram.org/file/bot123:ABC/documents/file_3.txt');
  assert.equal(saved.path, path.join(dir, 'inbox', 'file_3.txt'));
  assert.equal(fs.readFileSync(saved.path, 'utf8'), 'hello');
  assert.equal(saved.mimeType, 'text/plain');
  assert.equal(JSON.stringify(saved).includes('123:ABC'), false);

  await assert.rejects(actions.getFile({ botToken, fileId: 'F', path: 'inbox' }, task), /already exists/);
  await actions.getFile({ botToken, fileId: 'F', path: 'inbox', overwrite: true }, task);

  const inline = await actions.getFile({ botToken, fileId: 'F' }, task);
  assert.equal(inline.dataUri, `data:text/plain;base64,${Buffer.from('hello').toString('base64')}`);
  assert.equal(inline.size, 5);
});

test('getChat adds the member count for groups and keeps going without it', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('getChatMemberCount')
      ? { status: 400, json: { ok: false, description: 'Bad Request' } }
      : { json: { ok: true, result: { id: -100, type: 'supergroup', title: 'Team', username: 'team', description: 'Hi' } } }
  );
  const chat = await actions.getChat({ botToken, chatId: '@team' });
  assert.deepEqual(chat, {
    id: -100,
    type: 'supergroup',
    title: 'Team',
    username: 'team',
    description: 'Hi',
    inviteLink: null,
    link: 'https://t.me/team',
    memberCount: null,
  });
  fetchMock.restore();

  fetchMock = mockFetch(() => ({ json: { ok: true, result: { id: 5, type: 'private', first_name: 'Ana', last_name: 'B' } } }));
  const dm = await actions.getChat({ botToken, chatId: 5 });
  assert.equal(dm.title, 'Ana B');
  assert.equal(fetchMock.calls.length, 1);
});

test('getChatAdmins and getChatMember simplify members', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('getChatAdministrators')
      ? { json: { ok: true, result: [{ status: 'creator', user: { id: 1, first_name: 'Ana', username: 'ana' }, custom_title: 'Boss' }] } }
      : { json: { ok: true, result: { status: 'restricted', is_member: true, user: { id: 2, first_name: 'Bo' } } } }
  );
  const [admin] = await actions.getChatAdmins({ botToken, chatId: -100 });
  assert.deepEqual(admin, { id: 1, username: 'ana', name: 'Ana', isBot: false, status: 'creator', isAdmin: true, isMember: true, customTitle: 'Boss' });

  const member = await actions.getChatMember({ botToken, chatId: -100, userId: '2' });
  assert.deepEqual(fetchMock.calls[1].json(), { chat_id: -100, user_id: 2 });
  assert.equal(member.isMember, true);
  assert.equal(member.isAdmin, false);
});

test('setChatTitle, setChatDescription and leaveChat call their methods', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, result: true } }));
  await actions.setChatTitle({ botToken, chatId: -100, title: 'New' });
  await actions.setChatDescription({ botToken, chatId: -100 });
  await actions.leaveChat({ botToken, chatId: -100 });
  assert.deepEqual(
    fetchMock.calls.map((c) => [c.url.pathname.split('/').pop(), c.json()]),
    [
      ['setChatTitle', { chat_id: -100, title: 'New' }],
      ['setChatDescription', { chat_id: -100, description: '' }],
      ['leaveChat', { chat_id: -100 }],
    ]
  );
  await assert.rejects(actions.setChatTitle({ botToken, chatId: -100 }), /telegram\.setChatTitle: "title" param is required/);
});

test('getUpdates exposes file ids for videos, voice notes and stickers', async () => {
  fetchMock = mockFetch(() => ({
    json: {
      ok: true,
      result: [
        { update_id: 1, message: { ...sentMessage, video: { file_id: 'v' } } },
        { update_id: 2, message: { ...sentMessage, voice: { file_id: 'o' } } },
        { update_id: 3, message: { ...sentMessage, sticker: { file_id: 's' } } },
        { update_id: 4, message: { ...sentMessage, message_id: 8, text: undefined, pinned_message: { message_id: 7 } } },
      ],
    },
  }));
  const { updates } = await actions.getUpdates({ botToken, markAsRead: false });
  assert.equal(updates.pop().pinnedMessageId, 7);
  assert.deepEqual(
    updates.map((u) => [u.videoFileId, u.voiceFileId, u.stickerFileId]),
    [
      ['v', undefined, undefined],
      [undefined, 'o', undefined],
      [undefined, undefined, 's'],
    ]
  );
});

// Tipeline runs the plugin with access to the files a step names, not their folders.
// Saving must work run after run into a folder that exists, and into a new one.
test('getFile saves under Tipeline\'s file permissions, into an existing folder and a new one', () => {
  const dir = fs.realpathSync(tempDir());
  const save = (file) =>
    runUnderFileGrants({
      pluginDir: pluginDirOf(import.meta.url),
      action: 'getFile',
      params: { botToken: '123:ABC', fileId: 'F', path: file },
      files: [file],
      reply: (url) => (url.pathname.startsWith('/file/') ? { body: 'hello' } : { json: { ok: true, result: { file_id: 'F', file_path: 'documents/file_3.txt', file_size: 5 } } }),
    });

  for (const file of [path.join(dir, 'note.txt'), path.join(dir, 'new', 'deeper', 'note.txt')]) {
    const saved = save(file);
    assert.equal(saved.path, file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
  }
});
