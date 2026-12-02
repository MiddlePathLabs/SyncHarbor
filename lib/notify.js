'use strict';
// --- Notification Channels (Discord, Telegram, Gotify, Ntfy, custom webhook) ---
//
// Channels belong to the connection (decision 4): a user may want different
// destinations notified for different remote servers, and an event about a
// job is delivered through the channels of the connection that job runs on
// — the payload's connectionId says which. The one exception is authAlert:
// sign-in is a single global feature tied to no connection, so it goes to
// every connection's channels that subscribe to it.
//
// Dispatch is fire-and-forget from every call site (never awaited) so a slow
// or unreachable notification endpoint can never delay a sync's completion
// or the login response.

const { trimTrailing, formatBytes } = require('./logs');
const { resolveChannelSecrets } = require('./secrets');

function createNotify({ getConfig, logLine }) {
  // Strips Markdown/Discord-formatting metacharacters from externally-influenced
  // text (e.g. a login username, which is attacker-controlled and unauthenticated)
  // before it's interpolated into a notification message. Telegram (parse_mode
  // 'Markdown') and Discord embeds both render `[text](url)` as a clickable
  // masked link, so without this an attacker could inject a phishing link into
  // the admin's own notification channel via a crafted login attempt.
  function sanitizeForNotification(text) {
    return String(text).replace(/[\[\]()_*`~]/g, '');
  }

  function jobNameForNotification(jobId) {
    let job = null;
    try {
      job = ((getConfig() || {}).jobs || []).find((j) => j && j.id === jobId) || null;
    } catch (err) {
      job = null;
    }
    const name = job && typeof job.name === 'string' ? sanitizeForNotification(job.name).trim() : '';
    return name ? `${name}, ${jobId}` : jobId;
  }

  function buildEventContent(eventType, payload) {
    const workflowLabel = payload.workflow === 'push' ? 'Upload' : 'Download';
    // A notification names the job it is about (decision 4): the sync events
    // say which job's run ended, the explorer ones which job's connection
    // moved the item.
    // A named job is called by its name, with the ID beside it so the
    // notification still matches the logs.
    const jobLabel = payload.jobId ? ` (job ${jobNameForNotification(payload.jobId)})` : '';
    switch (eventType) {
      case 'syncSuccess':
        return {
          title: `✅ ${workflowLabel} Sync Succeeded${jobLabel}`,
          message: `Transferred ${payload.bytesTransferred ? formatBytes(payload.bytesTransferred) : 'data'} in ${payload.durationSeconds}s.`,
          color: 0x22c55e,
          priority: 'default'
        };
      case 'syncFailure':
        return {
          title: `❌ ${workflowLabel} Sync Failed${jobLabel}`,
          message: payload.error || 'Sync exited with a non-zero status. Check the logs for details.',
          color: 0xef4444,
          priority: 'high'
        };
      case 'explorerSuccess':
        return {
          title: `📤 File Explorer Transfer Complete`,
          message: `${payload.workflow === 'push' ? 'Pushed' : 'Pulled'} "${sanitizeForNotification(payload.itemName)}".`,
          color: 0x22c55e,
          priority: 'default'
        };
      case 'explorerFailure':
        return {
          title: `⚠️ File Explorer Transfer Failed`,
          message: `Failed to ${payload.workflow === 'push' ? 'push' : 'pull'} "${sanitizeForNotification(payload.itemName)}": ${payload.error || 'unknown error'}`,
          color: 0xef4444,
          priority: 'high'
        };
      case 'syncStuck':
        return {
          title: `🛑 ${workflowLabel} Sync Stuck${jobLabel}`,
          message: payload.error || 'A sync is stuck. Check the dashboard.',
          color: 0xef4444,
          priority: 'high'
        };
      case 'cooldownActivated':
        return {
          title: `⏳ Connection Cooldown Activated`,
          message: `${workflowLabel} sync failed — automatic retries are paused for 30 minutes to avoid repeatedly hitting the remote host.`,
          color: 0xf59e0b,
          priority: 'default'
        };
      case 'authAlert':
        return {
          title: `🔒 Failed Login Attempt`,
          message: `A failed login attempt was made for user "${sanitizeForNotification(payload.username)}".`,
          color: 0xef4444,
          priority: 'high'
        };
      default:
        return { title: '🔔 SyncHarbor Test', message: 'This is a test notification — your channel is configured correctly.', color: 0x6366f1, priority: 'default' };
    }
  }

  // Fails fast with a clear message instead of letting fetch() throw its own
  // cryptic "Failed to parse URL" (or, worse, quietly resolving against
  // nothing) when a channel is saved with an empty/relative server URL.
  function requireHttpUrl(url, label) {
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new Error(`${label} must be a valid http:// or https:// URL`);
    }
    return url;
  }

  // Best-effort extraction of the provider's own error explanation, so a test
  // failure reads as e.g. "Telegram API returned 400: can't parse entities"
  // instead of just the bare status code. res.clone() lets us try JSON first
  // and fall back to raw text without "body already consumed" errors.
  async function describeHttpError(res) {
    try {
      const body = await res.clone().json();
      const detail = body.description || body.message || body.error || body.errorDescription;
      if (detail) return `: ${detail}`;
    } catch (_) { /* not JSON */ }
    try {
      const text = (await res.text()).trim();
      if (text) return `: ${text.slice(0, 200)}`;
    } catch (_) { /* no readable body */ }
    return '';
  }

  async function sendDiscordNotification(channel, eventType, payload) {
    const { title, message, color } = buildEventContent(eventType, payload);
    const res = await fetch(requireHttpUrl(channel.webhookUrl, 'Discord webhook URL'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [{ title, description: message, color, timestamp: new Date().toISOString() }] })
    });
    if (!res.ok) throw new Error(`Discord webhook returned ${res.status}${await describeHttpError(res)}`);
  }

  // Escapes the three characters HTML parse mode treats as markup so plain
  // path/error text can never be misparsed as a tag. Telegram's legacy
  // 'Markdown' mode instead treats bare `_`/`*`/`[`/`]`/`` ` `` as formatting
  // syntax, so any filename or error message containing them (e.g. an
  // underscore in a path) trips "can't find end of entity" and the whole
  // notification is silently dropped by Telegram — HTML mode has no such
  // ambiguity for ordinary text.
  function escapeTelegramHtml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  async function sendTelegramNotification(channel, eventType, payload) {
    const { title, message } = buildEventContent(eventType, payload);
    const url = `https://api.telegram.org/bot${encodeURIComponent(channel.botToken)}/sendMessage`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: channel.chatId, text: `<b>${escapeTelegramHtml(title)}</b>\n${escapeTelegramHtml(message)}`, parse_mode: 'HTML' })
    });
    if (!res.ok) throw new Error(`Telegram API returned ${res.status}${await describeHttpError(res)}`);
  }

  async function sendGotifyNotification(channel, eventType, payload) {
    const { title, message, priority } = buildEventContent(eventType, payload);
    const gotifyPriority = priority === 'high' ? 8 : 5;
    const baseUrl = trimTrailing(requireHttpUrl(channel.serverUrl, 'Gotify server URL'), '/');
    const url = `${baseUrl}/message?token=${encodeURIComponent(channel.appToken)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, message, priority: gotifyPriority })
    });
    if (!res.ok) throw new Error(`Gotify server returned ${res.status}${await describeHttpError(res)}`);
  }

  async function sendNtfyNotification(channel, eventType, payload) {
    const { title, message, priority } = buildEventContent(eventType, payload);
    // Publish via ntfy's JSON API rather than the Title/Priority headers: header
    // values must be ByteString (Latin-1 only), and titles here contain emoji
    // (e.g. "🔔 SyncHarbor Test"), which throws when set as a header.
    const url = trimTrailing(requireHttpUrl(channel.serverUrl, 'Ntfy server URL'), '/');
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: channel.topic,
        title,
        message,
        priority: priority === 'high' ? 4 : 3
      })
    });
    if (!res.ok) throw new Error(`Ntfy server returned ${res.status}${await describeHttpError(res)}`);
  }

  async function sendCustomWebhookNotification(channel, eventType, payload) {
    const res = await fetch(requireHttpUrl(channel.url, 'Webhook URL'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: eventType, timestamp: new Date().toISOString(), ...payload })
    });
    if (!res.ok) throw new Error(`Webhook returned ${res.status}${await describeHttpError(res)}`);
  }

  const NOTIFICATION_SENDERS = {
    discord: sendDiscordNotification,
    telegram: sendTelegramNotification,
    gotify: sendGotifyNotification,
    ntfy: sendNtfyNotification,
    webhook: sendCustomWebhookNotification
  };

  // Fire-and-forget: never awaited by callers, so a slow/unreachable channel
  // can never delay a sync completion or the login response.
  // Channels saved before an event type existed have no setting for it. A
  // stuck or wedged sync is a kind of failure, so those channels get it if they
  // already get sync failures.
  function isSubscribed(events, eventType) {
    if (eventType === 'syncStuck' && events.syncStuck === undefined) return !!events.syncFailure;
    return !!events[eventType];
  }

  // The channels an event goes to: those of the connection it is about, or
  // - for an event about no connection, which today is only a failed sign-in
  // - every connection's, since a global event has no better home.
  function channelsFor(payload) {
    const stored = getConfig();
    const connections = stored.connections || [];
    const id = payload && payload.connectionId;
    if (id) {
      const connection = connections.find((c) => c && c.id === id);
      return (connection && connection.notifications && connection.notifications.channels) || [];
    }
    return connections.flatMap((c) => (c && c.notifications && c.notifications.channels) || []);
  }

  async function dispatchNotification(eventType, payload) {
    const channels = channelsFor(payload);
    const relevantChannels = channels.filter(ch => ch && ch.enabled && ch.events && isSubscribed(ch.events, eventType));

    // Notification problems used to be visible only in the container's stdout,
    // which meant a channel that silently stopped delivering (rotated webhook
    // URL, revoked token, rate limit) looked identical to "no event fired" from
    // the UI. Route the outcome into the same log the user already reads.
    if (relevantChannels.length === 0) {
      if (channels.length > 0) {
        notifyLog(payload, `[Notifications] Event "${eventType}" fired, but no enabled channel is subscribed to it.\n`);
      }
      return;
    }

    for (const channel of relevantChannels) {
      const label = channel.name || channel.type;
      const sender = NOTIFICATION_SENDERS[channel.type];
      if (!sender) {
        notifyLog(payload, `[Notifications] Channel "${label}" has unknown type "${channel.type}" — skipped.\n`);
        continue;
      }
      try {
        // A channel's credentials may live in a mounted file (4.2): read them
        // now, at send time, and fail the send by name if one cannot be read.
        await sender(resolveChannelSecrets(channel), eventType, payload);
        notifyLog(payload, `[Notifications] Sent "${eventType}" to "${label}".\n`);
      } catch (err) {
        console.error(`[Notifications] Failed to send "${eventType}" to channel "${label}":`, err.message);
        notifyLog(payload, `[Notifications] FAILED to send "${eventType}" to "${label}": ${err.message}\n`);
      }
    }
  }

  // Writes a notification-dispatch line to the log of the job the event is
  // about, and to the live view, so the outcome of a channel is where the user
  // already reads about that job. An event that names no job - a failed
  // sign-in, a connection's cooldown - goes to the app log (4.3).
  function notifyLog(payload, text) {
    logLine(payload, text);
  }

  return { dispatchNotification, senders: NOTIFICATION_SENDERS, buildEventContent };
}

module.exports = { createNotify };
