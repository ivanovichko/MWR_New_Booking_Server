const fetch = require('node-fetch');
const { storeSession, getSession } = require('./dbService');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36';

// ─── Logging helpers ─────────────────────────────────────────────────────────
const SNIPPET_LEN = 400;

// Compact summary of a request body (string, URLSearchParams, etc.). Truncates
// long values; redacts likely-sensitive fields by name.
function summarizeBody(body) {
  if (body == null) return '';
  let str = '';
  if (typeof body === 'string') str = body;
  else if (body instanceof URLSearchParams) str = body.toString();
  else if (Buffer.isBuffer(body)) return `<buffer ${body.length}b>`;
  else { try { str = String(body); } catch { return '<unprintable>'; } }
  // Redact obvious secrets in form-encoded bodies
  str = str.replace(/(password|otp|token|csrf)=([^&]*)/gi, (_, k) => `${k}=<redacted>`);
  return str.length > SNIPPET_LEN ? `${str.slice(0, SNIPPET_LEN)}…(${str.length}b)` : str;
}

// Trim a path/URL for log output. Keeps query string but cuts long values.
function shortUrl(url) {
  if (!url) return '';
  return url.length > 120 ? `${url.slice(0, 120)}…` : url;
}

// Compact summary of a response body (likely JSON or HTML).
function summarizeResponse(text, contentType = '') {
  if (!text) return '<empty>';
  const len = text.length;
  if (contentType.includes('application/json') || /^[\s\n]*[\[{]/.test(text)) {
    try {
      const json = JSON.parse(text);
      if (Array.isArray(json)) return `<array len=${json.length}>`;
      const keys = Object.keys(json);
      const summary = keys.slice(0, 8).map(k => {
        const v = json[k];
        if (Array.isArray(v)) return `${k}=[${v.length}]`;
        if (v && typeof v === 'object') return `${k}={...}`;
        if (typeof v === 'string') return `${k}="${v.slice(0, 30)}${v.length > 30 ? '…' : ''}"`;
        return `${k}=${v}`;
      }).join(' ');
      return `<json ${len}b: ${summary}${keys.length > 8 ? ' …' : ''}>`;
    } catch { /* fall through to raw snippet */ }
  }
  const snippet = text.slice(0, SNIPPET_LEN).replace(/\s+/g, ' ');
  return `<${len}b: ${snippet}${len > SNIPPET_LEN ? '…' : ''}>`;
}

// ─── Session cookie tracking ─────────────────────────────────────────────────
// TA's session cookie (`traveladvantage`) is re-issued on responses and the
// session id rotates; once rotated, the old id is logged out. So the server
// must (a) save whatever TA sends back, or its stored copy dies at the next
// rotation, and (b) own its session outright — a cookie shared with a browser
// the agent is working in means each side's rotation logs the other one out
// (that is what dropped agents into OTP). auth.html says to paste the cookie
// from a private window that is then left alone.

// Merge `name=value` pairs from Set-Cookie headers into a Cookie header string.
// Returns the input unchanged when nothing new arrived.
function mergeSetCookies(cookie, setCookies) {
  if (!setCookies.length) return cookie;
  const jar = new Map();
  for (const part of cookie.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1));
  }
  for (const sc of setCookies) {
    const pair = sc.split(';')[0];
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1);
    // A deleted cookie ("deleted" / Max-Age=0) is not a new session.
    if (!value || value === 'deleted' || /max-age=0\b/i.test(sc)) continue;
    jar.set(name, value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

// TA answers a dead session with its login (or OTP) page, often as a 200 after
// a redirect — a status check alone misses it.
function looksLoggedOut(res, text) {
  if (res.status === 401 || res.status === 403) return true;
  if (/\/(login|otp|verify)/i.test(new URL(res.url).pathname)) return true;
  return /id="(loginForm|loginfrm)"|name="otp"/i.test(text);
}

function sessionExpired() {
  return new Error('TA session expired — please re-authenticate via /auth');
}

// One authenticated request. Saves a rotated cookie from a logged-in response.
// If the response is logged out but another request rotated the stored cookie
// while this one was in flight (booking lookups fetch in parallel), retries
// once with the newer cookie before giving up.
async function taFetch(url, init, label) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const cookie = await getSession();
    if (!cookie) throw new Error('No TA session — please authenticate first via /auth');

    const t0 = Date.now();
    const res = await fetch(url, {
      ...init,
      headers: { ...init.headers, 'Cookie': cookie, 'User-Agent': UA },
    });
    const ms = Date.now() - t0;
    const ct = res.headers.get('content-type') || '';
    const text = await res.text();
    console.log(`[ta] ${label} ${shortUrl(url)} → ${res.status} (${ms}ms, ${ct.split(';')[0]}) ${summarizeResponse(text, ct)}`);

    if (looksLoggedOut(res, text)) {
      const latest = await getSession();
      if (attempt === 0 && latest && latest !== cookie) {
        console.log('[ta] logged-out response with a stale cookie — retrying with the rotated one');
        continue;
      }
      console.warn(`[ta] session expired (${label} ${shortUrl(url)})`);
      throw sessionExpired();
    }

    const merged = mergeSetCookies(cookie, res.headers.raw()['set-cookie'] || []);
    if (merged !== cookie) {
      await storeSession(merged);
      console.log('[ta] session cookie rotated — stored');
    }
    return { text, ct };
  }
}

// ─── Make an authenticated GET request to TA ─────────────────────────────────
async function taGet(url) {
  const { text } = await taFetch(url, { headers: {} }, 'GET');
  return text;
}

// ─── Make an authenticated POST request to TA ────────────────────────────────
async function taPost(url, body, extraHeaders = {}) {
  console.log(`[ta] POST ${shortUrl(url)} body=${summarizeBody(body)}`);
  const { text } = await taFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      ...extraHeaders,
    },
    body,
  }, 'POST');

  try { return JSON.parse(text); }
  catch {
    console.error(`[ta] POST ${shortUrl(url)} non-JSON response: ${text.slice(0, 200)}`);
    throw new Error('TA returned non-JSON response — session may be expired');
  }
}

module.exports = { taGet, taPost, mergeSetCookies, looksLoggedOut };
