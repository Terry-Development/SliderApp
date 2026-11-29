'use strict';

const crypto = require('node:crypto');
const { telegramAlertConfig } = require('./chatNotifications');

const PRODUCTION_SERVICE = 'srv-d5mv7en5r7bs73ddnmug';
const WEBHOOK_PATH = '/telegram/chat-webhook';
const WEBHOOK_URL = 'https://sliderapp.onrender.com' + WEBHOOK_PATH;
const SHORTCUT_ID_PREFIX = 'telegram-shortcut:';
const COMMAND_PATTERN = /^\/[a-z0-9_]{1,32}$/;
const MAX_AGE_SECONDS = 15 * 60;
const MAX_FUTURE_SECONDS = 30;

function isShortcutProduction(env) {
  return env.IS_PULL_REQUEST === 'false' && env.RENDER_SERVICE_ID === PRODUCTION_SERVICE;
}

function shortcutConfig(env = process.env) {
  if (!isShortcutProduction(env)) return null;
  if (env.TELEGRAM_SHORTCUTS_ENABLE !== 'true' && env.TELEGRAM_SHORTCUTS_PREFLIGHT !== 'true') return null;

  try {
    const bot = telegramAlertConfig(env);
    const secret = env.TELEGRAM_WEBHOOK_SECRET;
    const presets = JSON.parse(env.TELEGRAM_CHAT_SHORTCUTS_JSON);
    const activeSince = Number(env.TELEGRAM_SHORTCUTS_ACTIVE_SINCE);
    const enabled = env.TELEGRAM_SHORTCUTS_ENABLE === 'true';
    if (!bot || !/^[A-Za-z0-9_-]{32,256}$/.test(secret || '') ||
        !Number.isSafeInteger(Number(bot.chatId)) ||
        (enabled && (!Number.isSafeInteger(activeSince) || activeSince <= 0)) ||
        !presets || Array.isArray(presets) || typeof presets !== 'object') return null;

    const commands = new Map();
    for (const [name, text] of Object.entries(presets)) {
      const command = name.toLowerCase();
      if (!COMMAND_PATTERN.test(command) || commands.has(command) ||
          typeof text !== 'string' || !text.trim() || text.length > 4000) return null;
      commands.set(command, text);
    }
    return commands.size ? { ...bot, secret, commands, enabled, activeSince } : null;
  } catch {
    return null;
  }
}

function validWebhookSecret(supplied, expected) {
  const candidate = Buffer.from(supplied || '');
  const secret = Buffer.from(expected);
  return candidate.length === secret.length && crypto.timingSafeEqual(candidate, secret);
}

function shortcutMessage(update, config, now = Math.floor(Date.now() / 1000)) {
  const message = update?.message;
  const updateId = update?.update_id;
  if (!Number.isSafeInteger(updateId) || updateId < 1 || !message ||
      !Number.isSafeInteger(message.message_id) || message.message_id < 1 ||
      !Number.isSafeInteger(message.date) || message.date < config.activeSince ||
      message.date < now - MAX_AGE_SECONDS || message.date > now + MAX_FUTURE_SECONDS ||
      message.chat?.type !== 'private' || message.from?.is_bot !== false ||
      message.from.id !== Number(config.chatId) || message.chat.id !== Number(config.chatId) ||
      message.forward_origin || message.sender_chat || typeof message.text !== 'string') return null;

  const text = config.commands.get(message.text.trim().toLowerCase());
  if (text === undefined) return null;
  const botId = config.token.split(':', 1)[0];
  const key = crypto.createHash('sha256').update(`${botId}:${config.chatId}:${updateId}`).digest('hex');
  return { _id: SHORTCUT_ID_PREFIX + key, chatId: message.chat.id, text };
}

async function telegramApi(config, method, body, fetchFn) {
  const response = await fetchFn(`https://api.telegram.org/bot${config.token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
    redirect: 'error'
  });
  const responseBody = await response.json();
  if (!response.ok || !responseBody.ok) throw new Error('Telegram API request failed');
  return responseBody.result;
}

async function registerTelegramShortcutWebhook({
  env = process.env,
  fetchFn = fetch,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  const config = shortcutConfig(env);
  if (!config) {
    if (isShortcutProduction(env) &&
        (env.TELEGRAM_SHORTCUTS_ENABLE === 'true' || env.TELEGRAM_SHORTCUTS_PREFLIGHT === 'true')) {
      console.error('Telegram shortcuts: invalid production configuration');
    }
    return 'disabled';
  }

  const api = (method, body = {}) => telegramApi(config, method, body, fetchFn);
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const current = await api('getWebhookInfo');
      if (typeof current?.url !== 'string') throw new Error('Invalid Telegram webhook info');
      if (current.url && current.url !== WEBHOOK_URL) {
        console.warn('Telegram shortcuts: existing different webhook preserved');
        return 'foreign-webhook';
      }

      const chat = await api('getChat', { chat_id: config.chatId });
      if (chat?.type !== 'private' || chat.id !== Number(config.chatId)) {
        console.error('Telegram shortcuts: configured private chat could not be verified');
        return 'invalid-chat';
      }

      if (!config.enabled) {
        console.info('Telegram shortcuts preflight: private chat verified; webhook ' +
          (current.url ? 'already points to SliderApp' : 'is unset'));
        return 'preflight';
      }

      const registered = await api('setWebhook', {
        url: WEBHOOK_URL,
        secret_token: config.secret,
        allowed_updates: ['message'],
        drop_pending_updates: false
      });
      if (registered !== true) throw new Error('Telegram did not accept the webhook');
      const verified = await api('getWebhookInfo');
      if (verified?.url !== WEBHOOK_URL || !verified.allowed_updates?.includes('message')) {
        throw new Error('Telegram webhook verification failed');
      }
      console.info('Telegram shortcuts webhook registered and verified via getWebhookInfo');
      return 'verified';
    } catch {
      if (attempt === 4) {
        console.error('Telegram shortcuts webhook API checks failed after four attempts');
        return 'failed';
      }
      console.warn('Telegram shortcuts webhook API check will retry');
      await sleep(attempt * 2000);
    }
  }
}

module.exports = {
  WEBHOOK_PATH,
  SHORTCUT_ID_PREFIX,
  shortcutConfig,
  validWebhookSecret,
  shortcutMessage,
  registerTelegramShortcutWebhook
};
