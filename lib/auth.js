'use strict';
// Sign-in: the session tokens, the password hash and the TOTP check, plus
// parseCookie(). Everything reads the config through the getConfig() the
// entry hands in, so the module stays decoupled from where the config
// lives. lastUsedTotpStep is replay protection state that belongs to the
// process, exposed as a plain field the login route reads and advances.

const crypto = require('crypto');
const { trimTrailing } = require('./logs');

function createAuth({ getConfig }) {
  // Compares two strings without leaking how many leading characters matched.
  // A plain === returns as soon as it hits a differing byte, so the time it takes
  // correlates with how much of a guess was correct - which is exactly the signal
  // an attacker iterating on a forged session signature would measure.
  // timingSafeEqual requires equal-length buffers and throws otherwise, so the
  // length check is done first (length is not secret here: these are all
  // fixed-width hex digests or 6-digit codes).
  function safeCompare(a, b) {
    const bufA = Buffer.from(String(a), 'utf8');
    const bufB = Buffer.from(String(b), 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  // Hash password using Scrypt
  function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${hash}`;
  }

  // Verify password using Scrypt
  function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) return false;
    const [salt, hash] = storedHash.split(':');
    const checkHash = crypto.scryptSync(password, salt, 64).toString('hex');
    return safeCompare(hash, checkHash);
  }

  // Generate signed session token
  function generateSignedToken(username) {
    const currentConfig = getConfig();
    const expires = Date.now() + 30 * 24 * 60 * 60 * 1000; // 30 days
    const payload = JSON.stringify({ username, expires });
    const signature = crypto.createHmac('sha256', currentConfig.sessionSecret).update(payload).digest('hex');
    return Buffer.from(payload).toString('base64') + '.' + signature;
  }

  // Verify and decode signed session token
  function verifyToken(token) {
    if (!token) return null;
    try {
      const currentConfig = getConfig();
      const parts = token.split('.');
      if (parts.length !== 2) return null;
      const [payloadBase64, signature] = parts;
      const payloadStr = Buffer.from(payloadBase64, 'base64').toString('utf8');
      const expectedSignature = crypto.createHmac('sha256', currentConfig.sessionSecret).update(payloadStr).digest('hex');
      if (!safeCompare(signature, expectedSignature)) return null;

      const payload = JSON.parse(payloadStr);
      if (Date.now() > payload.expires) return null;
      return payload.username;
    } catch (err) {
      return null;
    }
  }

  // Decode base32 string to Buffer
  function base32Decode(base32) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const cleaned = trimTrailing(base32.toUpperCase(), '=');
    let val = 0;
    let count = 0;
    const bytes = [];

    for (let i = 0; i < cleaned.length; i++) {
      const idx = alphabet.indexOf(cleaned[i]);
      if (idx === -1) throw new Error('Invalid base32 character');
      val = (val << 5) | idx;
      count += 5;
      if (count >= 8) {
        bytes.push((val >>> (count - 8)) & 255);
        count -= 8;
      }
    }
    return Buffer.from(bytes);
  }

  // Verify TOTP 6-digit code
  function verifyTOTP(token, secret, window = 1) {
    return matchTOTP(token, secret, window) !== -1;
  }

  // Returns the 30-second time step a valid code belongs to, or -1.
  function matchTOTP(token, secret, window = 1) {
    try {
      const key = base32Decode(secret);
      const epoch = Math.floor(Date.now() / 1000);
      const counter = Math.floor(epoch / 30);

      for (let i = -window; i <= window; i++) {
        const cVal = counter + i;
        const buffer = Buffer.alloc(8);
        buffer.writeUInt32BE(0, 0);
        buffer.writeUInt32BE(cVal, 4);

        const hmac = crypto.createHmac('sha1', key).update(buffer).digest();
        const offset = hmac[hmac.length - 1] & 0xf;
        const codeVal = ((hmac[offset] & 0x7f) << 24) |
                        ((hmac[offset + 1] & 0xff) << 16) |
                        ((hmac[offset + 2] & 0xff) << 8) |
                        (hmac[offset + 3] & 0xff);

        const digits = 6;
        const mod = Math.pow(10, digits);
        const otp = String(codeVal % mod).padStart(digits, '0');

        if (safeCompare(otp, token)) {
          return cVal;
        }
      }
    } catch (err) {
      console.error('Error verifying TOTP:', err);
    }
    return -1;
  }

  // Parse single cookie value from Cookie header. A value that fails to decode
  // (the `lftp_session=%E0%A4%A` any client can send) makes that one cookie
  // absent instead of throwing: every caller already treats "no cookie" as "not
  // signed in", and one of them — the WebSocket handshake's verifyClient — runs
  // synchronously inside the 'upgrade' event, where no handler catches a throw
  // and the process dies (finding A17).
  function parseCookie(cookieHeader, name) {
    const list = {};
    if (cookieHeader) {
      cookieHeader.split(';').forEach(cookie => {
        const parts = cookie.split('=');
        const key = parts.shift().trim();
        try {
          list[key] = decodeURIComponent(parts.join('='));
        } catch (err) {
          // Undecodable value: leave the cookie unset.
        }
      });
    }
    return list[name];
  }

  return {
    safeCompare, hashPassword, verifyPassword, generateSignedToken, verifyToken,
    base32Decode, verifyTOTP, matchTOTP, parseCookie,
    // The time step of the last code used to sign in. A code stays valid for
    // about 90 seconds (matchTOTP's window), so without this a code read over
    // someone's shoulder or out of a proxy log could be used a second time. In
    // memory only: a restart forgets it, which at worst re-opens that one
    // 90-second window. The login route advances it.
    lastUsedTotpStep: -1
  };
}

module.exports = { createAuth };
