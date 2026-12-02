'use strict';
// Credentials that live in a mounted file (4.2).
//
// A secret field - a connection's SFTP password, a notification channel's
// webhook URL, bot token, app token, URL or topic - may hold `file:<path>`
// instead of the value itself. The file is read when the secret is used, so a
// rotated Docker secret needs no restart and nothing is read at boot. The
// stored value stays a path, which the API masks exactly like a password, so a
// client, an export or an API response carries neither the secret nor the path
// it came from.
//
// Reads never throw: a missing or unreadable file is reported by name, and the
// caller decides whether that is a failed run, a failed notification or a login
// that cannot be attempted. Nothing here returns the file's content on the
// error path.

const fs = require('fs');

// The one marker. A password that genuinely begins with `file:` is escaped by
// writing it as `file:file:...`, which readSecret() turns back into the literal
// value.
const SECRET_FILE_PREFIX = 'file:';

// The channel fields that are bearer credentials in their own right - a
// Discord webhook URL or a Telegram bot token is enough on its own to post as
// the user. `topic` is included because on a public server like ntfy.sh the
// topic name IS the capability: anyone who knows it can publish and subscribe.
// chatId/serverUrl stay visible - they are identifiers, not secrets, and they
// keep channels distinguishable in the settings list.
const CHANNEL_SECRET_FIELDS = ['webhookUrl', 'botToken', 'appToken', 'url', 'topic'];

function isFileSecret(value) {
  return typeof value === 'string' && value.startsWith(SECRET_FILE_PREFIX) && value.length > SECRET_FILE_PREFIX.length;
}

// The path a file-backed secret names, or null for a plain value.
function secretFilePath(value) {
  if (!isFileSecret(value)) return null;
  return value.slice(SECRET_FILE_PREFIX.length);
}

// { value } or { error }. One trailing newline is dropped, because that is what
// an editor and `echo` leave in a file and neither belongs to a password.
function readSecret(value) {
  const file = secretFilePath(value);
  if (file === null) return { value: typeof value === 'string' ? value : '' };
  if (file.startsWith(SECRET_FILE_PREFIX)) {
    // `file:file:...` is the literal value the user meant to type.
    return { value: file };
  }
  try {
    const text = fs.readFileSync(file, 'utf8');
    return { value: text.replace(/\r?\n$/, '') };
  } catch (err) {
    return { value: '', error: `the credentials file ${file} could not be read (${err.code || err.message})` };
  }
}

// A channel with its file-backed credentials read in, for one send. A field
// that cannot be read fails the send by name rather than being sent blank.
function resolveChannelSecrets(channel) {
  const resolved = { ...channel };
  for (const field of CHANNEL_SECRET_FIELDS) {
    if (!(field in channel)) continue;
    const secret = readSecret(channel[field]);
    if (secret.error) throw new Error(secret.error);
    resolved[field] = secret.value;
  }
  return resolved;
}

module.exports = {
  SECRET_FILE_PREFIX,
  CHANNEL_SECRET_FIELDS,
  isFileSecret,
  secretFilePath,
  readSecret,
  resolveChannelSecrets
};
