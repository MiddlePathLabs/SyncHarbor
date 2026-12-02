'use strict';
// Which Host headers the app trusts while web authentication is off.
//
// Without a password, the app lets in any browser on the local network. On its
// own that is open to DNS rebinding: a page on attacker.example switches its
// DNS to the app's LAN address, and from then on the browser treats
// http://attacker.example:9342 as that page's own origin. The Origin check
// passes (Origin and Host agree), the connection comes from the victim's
// private address, and the page can drive the whole API. What it cannot fake
// is the Host header: it is always the attacker's domain. So with
// authentication off, only names an outside attacker cannot control are
// accepted: IP addresses, localhost, single-label names (`tower`), the
// local-only suffixes below, and whatever ALLOWED_HOSTS lists.
const net = require('net');

const LOCAL_SUFFIXES = ['.localhost', '.local', '.lan', '.home.arpa', '.internal'];

// "nas.example.com, .home.example" -> ['nas.example.com', '.home.example'].
// An entry starting with a dot also matches every name under it.
function parseAllowedHosts(value) {
  return String(value || '').split(',').map((s) => s.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
}

// The host name of a Host header, without its port or IPv6 brackets.
function hostName(header) {
  const h = String(header).trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']') === -1 ? undefined : h.indexOf(']'));
  const colon = h.lastIndexOf(':');
  return (colon === -1 ? h : h.slice(0, colon)).replace(/\.$/, '');
}

// A request without a Host header (HTTP/1.0, some scripts) never came from a
// browser, so it has no rebinding to fear.
function isTrustedHost(header, allowed = []) {
  if (header === undefined || header === null || header === '') return true;
  const name = hostName(header);
  if (!name) return false;
  if (net.isIP(name)) return true;
  if (name === 'localhost' || !name.includes('.')) return true;
  if (LOCAL_SUFFIXES.some((s) => name.endsWith(s))) return true;
  return allowed.some((a) => (a.startsWith('.') ? name.endsWith(a) : name === a));
}

module.exports = { isTrustedHost, parseAllowedHosts, hostName };
