'use strict';

const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { registerTelegramShortcutWebhook } = require('../utils/telegramShortcuts');

const url = 'https://sliderapp.onrender.com/telegram/chat-webhook';
const chatId = 123456789;
const secret = 'isolated-fixture-secret_0123456789';
const env = {
  IS_PULL_REQUEST: 'false',
  RENDER_SERVICE_ID: 'srv-d5mv7en5r7bs73ddnmug',
  TELEGRAM_SHORTCUTS_ENABLE: 'true',
  TELEGRAM_SHORTCUTS_ACTIVE_SINCE: '1',
  TELEGRAM_CHAT_ID: String(chatId),
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
  TELEGRAM_WEBHOOK_SECRET: secret,
  TELEGRAM_CHAT_SHORTCUTS_JSON: JSON.stringify({
    '/beside': 'Fixture one',
    '/Joshua': "Fixture two , with punctuation",
    '/Call': 'Fixture three'
  }),
  ADMIN_PASSWORD: 'local-test-password'
};
let server;
let origin;
const stored = new Map();
const pushed = [];
const chatMessages = {
  async insertOne(message) {
    if (stored.has(message._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
    stored.set(message._id, message);
  },
  find(filter) {
    assert.deepEqual(filter, { deletedAt: { $exists: false } });
    return {
      sort() { return this; },
      limit() { return this; },
      async toArray() { return [...stored.values()].filter(message => !message.deletedAt); }
    };
  },
  async findOne({ id, ownerId }) {
    return [...stored.values()].find(message => message.id === id && (!ownerId || message.ownerId === ownerId));
  },
  async updateMany(filter, { $set }) {
    const matches = [...stored.values()].filter(message =>
      filter.id.$in.includes(message.id) && message.ownerId === filter.ownerId && !message.seenAt);
    for (const message of matches) Object.assign(message, $set);
    return { modifiedCount: matches.length };
  },
  async updateOne({ id }, { $set }) {
    const message = await this.findOne({ id });
    message.reactions = { partner: $set['reactions.partner'] };
    return { matchedCount: 1 };
  },
  async replaceOne(filter, replacement) {
    const message = await this.findOne(filter);
    if (!message) return { modifiedCount: 0 };
    stored.set(message._id, replacement);
    return { modifiedCount: 1 };
  }
};

before(() => {
  Object.assign(process.env, env);
  require('../db/mongodb').getDatabase = async () => ({
    collection(name) {
      if (name === 'chat_messages') return chatMessages;
      assert.equal(name, 'subscriptions');
      return {
        find(filter) {
          assert.deepEqual(filter, { ownerId: 'partner' });
          return { toArray: async () => [{ endpoint: 'https://example.test/isolated-subscription' }] };
        }
      };
    }
  });
  require('web-push').sendNotification = async (_subscription, payload) => pushed.push(JSON.parse(payload));
  server = require('../server').listen(0);
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

function update(id, text, fields = {}) {
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, is_bot: false },
      text,
      ...fields
    }
  };
}

function webhook(payload, suppliedSecret = secret) {
  return fetch(origin + '/telegram/chat-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': suppliedSecret },
    body: JSON.stringify(payload)
  });
}

function chat(path, method, ownerId, body) {
  return fetch(origin + '/chat/messages' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-admin-password': env.ADMIN_PASSWORD,
      'x-user-id': ownerId
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

for (const [index, [command, expected]] of Object.entries([
  ['/BeSiDe', 'Fixture one'],
  ['/jOsHuA', 'Fixture two , with punctuation'],
  ['/cALL', 'Fixture three']
])) {
  test(`${command} stores the configured text as Terence and replies only with the acknowledgement`, async () => {
    const response = await webhook(update(Number(index) + 1, command));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { method: 'sendMessage', chat_id: chatId, text: '✅ Sent' });
    const message = [...stored.values()].at(-1);
    assert.equal(message.ownerId, 'terence');
    assert.equal(message.sender, 'Terence');
    assert.equal(message.text, expected);
    assert.ok(message.createdAt instanceof Date);
    assert.equal(pushed.at(-1).tag, `sliderapp-chat-${message.id}`);
  });
}

test('wrong or missing webhook secret prevents storage', async () => {
  const count = stored.size;
  for (const bad of ['x'.repeat(secret.length), '']) {
    assert.equal((await webhook(update(10, '/call'), bad)).status, 403);
  }
  assert.equal(stored.size, count);
});

test('unauthorised users, non-private chats and bots are ignored', async () => {
  const count = stored.size;
  for (const fields of [
    { from: { id: chatId + 1, is_bot: false } },
    { chat: { id: chatId + 1, type: 'private' } },
    { chat: { id: chatId, type: 'group' } },
    { from: { id: chatId, is_bot: true } }
  ]) {
    assert.equal(await (await webhook(update(10, '/call', fields))).text(), 'OK');
  }
  assert.equal(stored.size, count);
});

test('malformed, forwarded, unknown, stale and future updates are ignored', async () => {
  const count = stored.size;
  const now = Math.floor(Date.now() / 1000);
  for (const payload of [
    update(-1, '/call'), update('10', '/call'), update(10, '/call', { message_id: 0 }),
    update(10, '/call', { date: now - 901 }), update(10, '/call', { date: now + 90 }),
    update(10, '/call', { forward_origin: {} }), update(10, '/call someone'),
    update(10, '/unknown'), update(10, null), { update_id: 10, edited_message: {} }
  ]) {
    assert.equal(await (await webhook(payload)).text(), 'OK');
  }
  assert.equal(stored.size, count);
});

test('queued commands predating activation are ignored', async () => {
  const count = stored.size;
  process.env.TELEGRAM_SHORTCUTS_ACTIVE_SINCE = String(Math.floor(Date.now() / 1000));
  try {
    const date = Math.floor(Date.now() / 1000) - 60;
    assert.equal(await (await webhook(update(20, '/call', { date }))).text(), 'OK');
    assert.equal(stored.size, count);
  } finally {
    process.env.TELEGRAM_SHORTCUTS_ACTIVE_SINCE = env.TELEGRAM_SHORTCUTS_ACTIVE_SINCE;
  }
});

test('concurrent retries create one message and one push; read, react and delete work without resurrecting it', async () => {
  const count = stored.size;
  const pushCount = pushed.length;
  const payload = update(30, '/beside');
  const responses = await Promise.all([webhook(payload), webhook(payload)]);
  const bodies = await Promise.all(responses.map(response => response.text()));
  assert.equal(bodies.filter(body => body.includes('✅ Sent')).length, 1);
  assert.equal(stored.size, count + 1);
  assert.equal(pushed.length, pushCount + 1);

  const { id } = [...stored.values()].at(-1);
  const seen = await chat('/seen', 'POST', 'partner', { ids: [id] });
  assert.equal((await seen.json()).updated, 1);
  const reaction = await chat(`/${id}/reaction`, 'PATCH', 'partner', { emoji: '❤️' });
  assert.deepEqual((await reaction.json()).reactions, { partner: '❤️' });
  assert.equal((await chat(`/${id}`, 'DELETE', 'partner')).status, 404);
  assert.equal((await chat(`/${id}`, 'DELETE', 'terence')).status, 200);
  assert.deepEqual(Object.keys([...stored.values()].at(-1)).sort(), ['_id', 'deletedAt']);
  assert.equal(await (await webhook(payload)).text(), 'OK');
  const listed = await (await chat('', 'GET', 'partner')).json();
  assert.equal(listed.some(message => message.id === id), false);
  assert.equal(pushed.length, pushCount + 1);
});

test('preview and other Render services refuse requests and skip registration even with inherited config', async () => {
  for (const overrides of [
    { IS_PULL_REQUEST: 'true' },
    { RENDER_SERVICE_ID: 'srv-preview' }
  ]) {
    Object.assign(process.env, overrides);
    try {
      assert.equal((await webhook(update(40, '/call'))).status, 404);
      assert.equal(await registerTelegramShortcutWebhook({
        env: { ...env, ...overrides },
        fetchFn: () => assert.fail('preview called Telegram')
      }), 'disabled');
    } finally {
      Object.assign(process.env, env);
    }
  }
});

function fakeTelegram(responses, calls) {
  return async (endpoint, options) => {
    const method = endpoint.split('/').at(-1);
    calls.push([method, JSON.parse(options.body)]);
    const response = responses.shift();
    assert.ok(response, 'Unexpected Telegram request');
    if (response instanceof Error) throw response;
    return { ok: true, json: async () => ({ ok: true, result: response }) };
  };
}

test('preflight reads existing webhook and verifies the private chat without registering', async () => {
  const calls = [];
  const result = await registerTelegramShortcutWebhook({
    env: { ...env, TELEGRAM_SHORTCUTS_ENABLE: 'false', TELEGRAM_SHORTCUTS_PREFLIGHT: 'true' },
    fetchFn: fakeTelegram([{ url: '' }, { type: 'private', id: chatId }], calls)
  });
  assert.equal(result, 'preflight');
  assert.deepEqual(calls.map(([method]) => method), ['getWebhookInfo', 'getChat']);
});

test('registration preserves an unrelated webhook', async () => {
  const calls = [];
  const result = await registerTelegramShortcutWebhook({
    env,
    fetchFn: fakeTelegram([{ url: 'https://example.test/other-webhook' }], calls)
  });
  assert.equal(result, 'foreign-webhook');
  assert.deepEqual(calls.map(([method]) => method), ['getWebhookInfo']);
});

test('registration retries timeouts and verifies Telegram has the expected webhook', async () => {
  const calls = [];
  const delays = [];
  const result = await registerTelegramShortcutWebhook({
    env,
    sleep: async ms => delays.push(ms),
    fetchFn: fakeTelegram([
      new Error('Synthetic network timeout'),
      { url: '' }, { type: 'private', id: chatId }, true,
      { url, allowed_updates: ['message'] }
    ], calls)
  });
  assert.equal(result, 'verified');
  assert.deepEqual(delays, [2000]);
  assert.deepEqual(calls.map(([method]) => method), [
    'getWebhookInfo', 'getWebhookInfo', 'getChat', 'setWebhook', 'getWebhookInfo'
  ]);
  assert.deepEqual(calls[3][1], {
    url, secret_token: secret, allowed_updates: ['message'], drop_pending_updates: false
  });
});

test('registration refuses to activate for an unverified private chat', async () => {
  const calls = [];
  const result = await registerTelegramShortcutWebhook({
    env,
    fetchFn: fakeTelegram([{ url: '' }, { type: 'group', id: chatId }], calls)
  });
  assert.equal(result, 'invalid-chat');
  assert.deepEqual(calls.map(([method]) => method), ['getWebhookInfo', 'getChat']);
});
