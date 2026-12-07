// ==UserScript==
// @name         MWR Zoho Tools
// @namespace    https://traveladvantage.com
// @version      0.36.1
// @description  TA booking tools for Zoho Desk — booking panel, duplicates, notes, supplier email, chat translation
// @match        https://desk.zoho.com/agent/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      mwr-new-booking-server.onrender.com
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/ivanovichko/MWR_New_Booking_Server/main/frontend/MWR%20Zoho%20Tools.user.js
// @downloadURL  https://raw.githubusercontent.com/ivanovichko/MWR_New_Booking_Server/main/frontend/MWR%20Zoho%20Tools.user.js
// ==/UserScript==

// Overlay replacement for the Zoho Desk extension in TA_Zoho_beta/. The extension
// works but can only be installed through the marketplace / Developer Space, which
// we have no approval for. An overlay needs no install, no OAuth client and no
// keys — and, decisively, its writes are authored by the agent who clicked, which
// the extension's single org-level OAuth token cannot do.
//
// Two call paths:
//   zdGet/zdPost — same-origin to Zoho Desk. See tasks/zoho-endpoints.md.
//   api.*        — GM_xmlhttpRequest to the Render backend (page-origin XHR to
//                  Render is blocked by Desk's CSP).
//
// Everything TA-side (booking parse, note HTML, member profile) is helpdesk-
// agnostic on the backend; this overlay is now its only client.

(function () {
  'use strict';

  // ===== CONFIG =====
  const BACKEND_URL = 'https://mwr-new-booking-server.onrender.com';

  // ─── AI functionality — Groq booking-reference extraction ────────────────────
  // Deprecated 2026-09-15, restored 2026-10-04. The backend has a matching
  // AI_ENABLED flag (env on Render) and answers 410 on /extract when it is off;
  // the two must be on together. Translation no longer goes through the backend
  // — it is Zia's, same-origin (see ZIA TRANSLATION) — and ignores this flag. With this off the panel finds
  // its booking from the ticket ↔ booking link table and falls back to Change
  // Booking.
  const AI_ENABLED = true;

  // Fallback only. resolveOrgId() prefers a value read from the live page so a
  // different org (or the .eu test org) works without editing the script.
  const ORG_ID_FALLBACK = '914515468';

  const TA_BASE = 'https://traveladvantage.com';

  // ===== THEME =====
  const THEME = {
    font:    'system-ui,sans-serif',
    shadow:  '0 8px 30px rgba(0,0,0,0.25)',
    radius:  '10px',
    border:  '#eee',
    text:    '#333',
    muted:   '#888',
    subtle:  '#999',
    primary: '#6f42c1',
    success: '#28a745',
    danger:  '#dc3545',
    warn:    '#ffc107',
    info:    '#17a2b8',
  };

  // Tampermonkey sandboxes `window` whenever @grant is used, so page globals such
  // as desk_urls are only reachable through unsafeWindow.
  const pageWindow = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  // ===== STATE =====
  // Keyed by Zoho ticket id; survives SPA navigation, resets on full reload.
  const ticketBookingCache = {};
  const reservationsCache  = {};
  const aiReconfCache      = {};  // bookingId -> normalised AI reconfirmation entries
  const ticketMetaCache    = {};  // ticketId -> meta, so a pinned flow reads ITS ticket's meta

  // ===== TICKET PINNING =====
  // Desk is an SPA and TA/Render calls take seconds (a cold Render ~30s), so the
  // agent is routinely on another ticket by the time a request returns. A flow
  // that re-read currentTicketId after an await wrote the old ticket's data onto
  // the new one: a booking permanently linked to the wrong ticket, a ticket's
  // contact repointed at another ticket's member.
  // The rule: capture the ticket id when a flow starts, send every write to that
  // id, and touch panel state or the screen only while it is still current.
  const isCurrentTicket = (ticketId) => !!ticketId && ticketId === currentTicketId;
  let panelUserOverride = null;   // member picked via Find member
  let currentTicketId   = null;
  let currentBookingId  = null;
  let currentTicketMeta = null;   // { ticketNumber, subject, status } for the link row
  const duplicateCache  = {};     // ticketId -> merged duplicate rows
  let dupIncludeClosed  = false;  // Zoho returns Closed tickets by default
  let panelNotice       = null;   // { text, bookingId } when a lookup did not land — console + Change-row prefill, never rendered
  let pendingMemberQuery = null;  // consumed by the Member section to auto-search
  let panelUserSource    = null;  // 'booking' | 'email' | 'name' | 'manual' — gates write-back
  let currentChatThreadId = null; // set when the ticket carries an ONLINE_CHAT thread
  const chatCache       = {};     // ticketId -> { lines, translated, trimmedMetadata }
  const fromAddressCache = {};    // departmentId -> active+verified sender addresses

  // ===== SECRET =====
  // The repo that serves this script is public, so nothing may be hardcoded. The
  // agent enters the backend shared secret once; it lives in Tampermonkey storage.
  function getSecret() {
    return GM_getValue('ta_backend_secret', '');
  }

  function promptForSecret(force) {
    const existing = getSecret();
    if (existing && !force) return existing;
    const entered = window.prompt(
      'MWR Zoho Tools — backend key\n\n' +
      'Paste the backend shared secret (ask Ivan if you do not have it).\n' +
      'It is stored locally in Tampermonkey and never sent anywhere except the ' +
      'MWR backend.',
      ''
    );
    if (entered && entered.trim()) {
      GM_setValue('ta_backend_secret', entered.trim());
      showToast('Backend key saved.', 'success');
      return entered.trim();
    }
    return existing;
  }

  // ===== ZOHO DESK — same-origin =====
  // Portal slug comes from the URL so this is not pinned to one portal:
  //   /agent/{portal}/{department}/tickets/details/{ticketId}
  function getPortalSlug() {
    const m = location.pathname.match(/^\/agent\/([^/]+)\//);
    return m ? m[1] : 'mwrlife';
  }

  function zdBase() {
    return `/supportapi/zd/${getPortalSlug()}/api/v1`;
  }

  function resolveOrgId() {
    try {
      const du = pageWindow.desk_urls;
      if (du) {
        for (const k of ['orgId', 'orgid', 'organizationId', 'zdOrgId']) {
          if (du[k]) return String(du[k]);
        }
      }
    } catch (e) { /* page globals are not guaranteed */ }
    return ORG_ID_FALLBACK;
  }

  // ===== WRITE TOKEN =====
  // Desk rejects any write without `X-ZCSRF-TOKEN: deskcsrfparam=<token>` (a raw
  // value 422s on format; a wrong token 401s). Rather than hardcode where that
  // token lives — it is neither the CSRF_TOKEN cookie nor desk_urls.csrf_token,
  // and Zoho is free to move it — we observe the header on Desk's own outgoing
  // writes and reuse it verbatim.
  //
  // This is deliberately source-agnostic: it keeps working if Zoho changes where
  // the token is stored, and the script never has to go rummaging through cookies
  // or storage. Desk POSTs a "recent items" record every time a ticket is opened,
  // so the header is normally observed before the agent can click anything.
  const CSRF_HEADER = 'X-ZCSRF-TOKEN';
  // Verified against every write endpoint: the parameter is crmcsrfparam (shared
  // Zoho CRM infrastructure), NOT deskcsrfparam, and the token is the page's own
  // desk_urls.csrf_token. With this, comments, sendReply and PATCH all return 404
  // against a nonexistent ticket — i.e. authentication passes.
  const CSRF_PARAM = 'crmcsrfparam';
  let observedCsrfHeader = null;

  function installTokenObserver() {
    const capture = (name, value) => {
      if (String(name).toLowerCase() !== CSRF_HEADER.toLowerCase()) return;
      const v = String(value || '');
      if (v) observedCsrfHeader = v;
    };

    const origSet = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      try { if (!this.__taOwn) capture(name, value); } catch (e) { /* never break the app */ }
      return origSet.apply(this, arguments);
    };

    const origFetch = pageWindow.fetch;
    pageWindow.fetch = function (input, init) {
      try {
        if (!(init && init.__taOwn)) {
          const h = (init && init.headers) || (input && input.headers);
          if (h) {
            if (h.forEach) h.forEach((v, k) => capture(k, v));
            else Object.keys(h).forEach((k) => capture(k, h[k]));
          }
        }
      } catch (e) { /* never break the app */ }
      return origFetch.apply(this, arguments);
    };
  }

  // Read fresh from the page on every write. The previous approach — observing the
  // header on Desk's own writes — was unreliable: Desk emits it only when it
  // happens to write, so the cached copy went stale and produced
  // "You are not authenticated to perform this operation". The observer is kept
  // only as a fallback in case Zoho renames desk_urls.
  function getCsrfHeader() {
    const tok = (pageWindow.desk_urls || {}).csrf_token;
    if (tok) return CSRF_PARAM + '=' + tok;
    return observedCsrfHeader;
  }

  async function zdRequest(path, opts = {}) {
    const method = opts.method || 'GET';
    const headers = { orgId: resolveOrgId() };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') {
      const token = getCsrfHeader();
      if (!token) {
        throw new Error('Zoho Desk write token unavailable — reload the ticket page and retry.');
      }
      headers[CSRF_HEADER] = token;
    }
    const res = await fetch(zdBase() + path, {
      method,
      credentials: 'same-origin',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      __taOwn: true,   // keeps the observer from re-capturing our own header
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { /* non-JSON */ }
    if (!res.ok) {
      // Zoho's INVALID_DATA carries an errors[] naming the offending field; the
      // top-level message alone ("validation restrictions") is undiagnosable.
      let msg = (json && (json.message || json.errorCode)) || `HTTP ${res.status}`;
      const fields = (json && Array.isArray(json.errors))
        ? json.errors.map((e) => `${String(e.fieldName || '?').replace(/^\//, '')} (${e.errorType || 'invalid'})`)
        : [];
      if (fields.length) msg += ' → ' + fields.join(', ');
      console.error(`[ta] ${method} ${path} failed`, res.status, json);
      throw new Error(`Zoho Desk ${method} ${path} failed: ${msg}`);
    }
    return json;
  }

  // Zoho rejects note content over ~32000 with INVALID_DATA → /content:invalid
  // (boundary measured between 31882 and 32038). A real email body carrying
  // inline base64 images passes that easily, which is what broke merge. The
  // budget is counted in UTF-8 BYTES, not characters: a Cyrillic or accented
  // transcript costs two bytes per character and would otherwise slip through a
  // character-based check.
  const COMMENT_MAX_BYTES = 30000;   // headroom under the limit

  function utf8Bytes(str) {
    try { return new TextEncoder().encode(str).length; } catch (e) { return str.length * 2; }
  }

  function truncateForComment(html) {
    if (utf8Bytes(html) <= COMMENT_MAX_BYTES) return html;
    const notice = '<p><em>… truncated — the original exceeded Zoho\u2019s note size limit. Open the source ticket for the full message.</em></p>';
    const budget = COMMENT_MAX_BYTES - utf8Bytes(notice);
    let lo = 0, hi = html.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (utf8Bytes(html.slice(0, mid)) <= budget) lo = mid; else hi = mid;
    }
    return html.slice(0, lo) + notice;
  }

  // Every note goes through here so the size cap cannot be forgotten at a call site.
  function postComment(ticketId, html, isPublic = false) {
    return zdPost(`/tickets/${ticketId}/comments`, {
      content: truncateForComment(html),
      contentType: 'html',
      isPublic,
    });
  }

  const zdGet   = (path)       => zdRequest(path);
  const zdPost  = (path, body) => zdRequest(path, { method: 'POST', body });
  const zdPatch = (path, body) => zdRequest(path, { method: 'PATCH', body });

  // ===== BACKEND =====
  function gmRequest(method, url, data) {
    return new Promise((resolve) => {
      const headers = { 'Content-Type': 'application/json' };
      const secret = getSecret();
      if (secret) headers.Authorization = 'Bearer ' + secret;
      GM_xmlhttpRequest({
        method,
        url,
        headers,
        timeout: 60000,   // Render free tier can take ~30s to wake
        ontimeout: () => resolve({ ok: false, status: 0, data: { error: 'Request timed out' } }),
        data: data !== undefined ? JSON.stringify(data) : undefined,
        onload: (res) => {
          try {
            resolve({ ok: res.status >= 200 && res.status < 300, status: res.status, data: JSON.parse(res.responseText) });
          } catch (e) {
            // A Render cold start answers with an HTML wake-up page.
            resolve({ ok: false, status: res.status, data: { error: 'Invalid JSON from server (Render may be waking up — retry in ~30s)' } });
          }
        },
        onerror: () => resolve({ ok: false, status: 0, data: { error: 'Could not reach the MWR backend. The first request may take ~30s to wake Render.' } }),
      });
    });
  }

  const gmGet  = (url)       => gmRequest('GET', url);
  const gmPost = (url, data) => gmRequest('POST', url, data);

  // Every backend route lives under /api and requires the shared secret, which
  // gmRequest attaches as a bearer token.
  const api = {
    extract:          (body)   => gmPost(`${BACKEND_URL}/api/extract`, body),
    booking:          (id)     => gmGet(`${BACKEND_URL}/api/booking/${encodeURIComponent(id)}`),
    findUser:         (query)  => gmPost(`${BACKEND_URL}/api/find-user`, { query }),
    user:             (userId) => gmGet(`${BACKEND_URL}/api/user/${encodeURIComponent(userId)}`),
    userReservations: (userId) => gmGet(`${BACKEND_URL}/api/user/${encodeURIComponent(userId)}/reservations`),
    aiReconfirmation: (id)     => gmGet(`${BACKEND_URL}/api/booking/${encodeURIComponent(id)}/ai-reconfirmation`),
    linkTicketBooking: (body)  => gmPost(`${BACKEND_URL}/api/ticket-booking`, body),
    ticketBooking:    (ticketId) =>
      gmGet(`${BACKEND_URL}/api/ticket-booking/${encodeURIComponent(ticketId)}`),
    bookingTickets:   (bookingId, exclude) =>
      gmGet(`${BACKEND_URL}/api/booking-tickets/${encodeURIComponent(bookingId)}` +
            (exclude ? `?exclude=${encodeURIComponent(exclude)}` : '')),
  };

  // ===== UI HELPERS (ported from the Freshdesk script — DOM-framework agnostic) =====
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  // navigator.clipboard needs a secure context and can be absent inside the
  // userscript sandbox, so fall back to the legacy path rather than failing.
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* fall through */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) { return false; }
  }

  function showToast(message, type = 'success', duration = 4000) {
    const colors = { success: THEME.success, error: THEME.danger, info: THEME.info, warning: '#fd7e14' };
    const toast = document.createElement('div');
    toast.style.cssText = `position:fixed;bottom:24px;right:24px;background:${colors[type] || THEME.success};color:#fff;padding:12px 18px;border-radius:8px;font-size:13px;font-family:${THEME.font};box-shadow:0 4px 14px rgba(0,0,0,0.25);z-index:9999999;max-width:360px;line-height:1.5;`;
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), duration);
  }

  // One <style> for the one thing an inline style attribute cannot express.
  // Idempotent by id, like the rail's own self-heal check, because Desk can tear
  // the head around on SPA navigation.
  function ensureStyles() {
    if (document.getElementById('taStyles')) return;
    const style = document.createElement('style');
    style.id = 'taStyles';
    // Cards are solid while in use and fade to 70% once the pointer has been off
    // one for 5 seconds; coming back turns it solid again after 0.3s, so a cursor
    // just passing over does nothing. Both are transition *delays*: the resting
    // rule's delay is the fade-out wait, the :hover rule's is the re-entry wait.
    // Typing inside keeps a card solid. A card is born `ta-fresh` (solid) so a
    // new rail starts visible and fades on the same 5-second clock.
    // A collapsed card shrinks to its header text, which then shows its summary.
    style.textContent = [
      '@keyframes ta-spin{to{transform:rotate(360deg)}}',
      // The rail box itself ignores the pointer (see injectPanels); cards take it.
      '.ta-card{opacity:.7;transition:opacity .25s ease 5s;pointer-events:auto}',
      '.ta-card.ta-fresh{opacity:1}',
      '.ta-card:hover{opacity:1;transition:opacity .15s ease .3s}',
      '.ta-card:focus-within{opacity:1;transition:opacity .15s ease 0s}',
      '.ta-card .ta-card-summary{display:none}',
      '.ta-card.ta-collapsed .ta-card-summary{display:inline}',
      // max-content, not auto: Booking is in normal flow and auto would stretch
      // it back to the rail's width.
      `.ta-card.ta-collapsed{width:max-content!important;max-width:${CARD_WIDTH}px}`,
      '.ta-card.ta-collapsed>.ta-card-header{border-bottom:none!important}',
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  function spinnerHtml(size) {
    const px = size || 20;
    return `<span style="display:inline-block;width:${px}px;height:${px}px;box-sizing:border-box;`
      + `border:2px solid ${THEME.border};border-top-color:${THEME.primary};border-radius:50%;`
      + `animation:ta-spin .8s linear infinite;vertical-align:middle;"></span>`;
  }

  // innerHTML rather than textContent so the label can be the spinner. Every
  // call site passes plain text or our own markup, never anything from TA.
  async function withButtonLoading(btn, loadingLabel, fn) {
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = loadingLabel || spinnerHtml(12);
    try { return await fn(); }
    finally { btn.disabled = false; btn.innerHTML = orig; }
  }

  function makeDraggable(modal, handle) {
    let ox = 0, oy = 0, dragging = false;
    handle.style.cursor = 'move';
    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button, a, input, select, textarea')) return;
      dragging = true;
      const rect = modal.getBoundingClientRect();
      modal.style.left = rect.left + 'px';
      modal.style.top = rect.top + 'px';
      modal.style.transform = 'none';
      ox = e.clientX - rect.left;
      oy = e.clientY - rect.top;
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const rect = modal.getBoundingClientRect();
      const margin = 40;
      const nx = Math.max(margin - rect.width, Math.min(window.innerWidth - margin, e.clientX - ox));
      const ny = Math.max(0, Math.min(window.innerHeight - margin, e.clientY - oy));
      modal.style.left = nx + 'px';
      modal.style.top = ny + 'px';
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  }

  // Stops Desk's own keyboard shortcuts firing while the agent types in our modal.
  function trapKeyEventsForModal(modalElement) {
    const types = ['keydown', 'keyup', 'keypress'];
    const handler = (e) => {
      if (!modalElement.isConnected) {
        types.forEach((t) => window.removeEventListener(t, handler, true));
        return;
      }
      if (modalElement.contains(e.target)) e.stopImmediatePropagation();
    };
    types.forEach((t) => window.addEventListener(t, handler, true));
  }

  function createModal(id, title, opts = {}) {
    const existing = document.getElementById(id);
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.id = id;
    modal.style.cssText = `position:fixed;background:#fff;border-radius:${THEME.radius};box-shadow:${THEME.shadow};z-index:${opts.zIndex || 999999};font-family:${THEME.font};display:flex;flex-direction:column;` + (opts.style || '');

    const header = document.createElement('div');
    header.style.cssText = `padding:12px 16px;border-bottom:1px solid ${THEME.border};display:flex;justify-content:space-between;align-items:center;flex-shrink:0;cursor:move;`;
    const titleEl = document.createElement('span');
    titleEl.style.cssText = `font-weight:600;font-size:14px;color:${THEME.text};`;
    titleEl.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '×';
    closeBtn.style.cssText = 'background:none;border:none;font-size:18px;color:#aaa;cursor:pointer;';
    closeBtn.onclick = () => modal.remove();
    header.appendChild(titleEl);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.style.cssText = 'flex:1;overflow-y:auto;padding:16px;' + (opts.bodyStyle || '');

    modal.appendChild(header);
    modal.appendChild(body);
    document.body.appendChild(modal);
    if (!opts.noDrag) makeDraggable(modal, header);
    trapKeyEventsForModal(modal);
    return { modal, header, body, closeBtn };
  }

  // ===== TICKET CONTEXT =====
  // /agent/{portal}/{dept}/tickets/details/{ticketId}
  function getZohoTicketId() {
    const m = location.pathname.match(/\/tickets\/details\/(\d+)/);
    return m ? m[1] : null;
  }

  // Migrated tickets carry the old Freshdesk routing address in ticket.email
  // (e.g. traveladvantagecommember@mwrlife.freshdesk.com), not the customer's.
  // Helpdesk system addresses must never be used to identify a member or to hunt
  // for duplicates — they match either nothing or everything.
  const SYSTEM_EMAIL_DOMAINS = /@([a-z0-9-]+\.)*(freshdesk|zohodesk)\.com$/i;

  // Shared company mailboxes. Mail forwarded through member@traveladvantage.com
  // lands on a contact whose own lastName is that address, so treating it as a
  // customer identity searches TA for the mailbox instead of the member and
  // leaves every such ticket attached to the same placeholder contact.
  const SHARED_MAILBOXES = /^(member|support|info|help|noreply|no-reply|bookings?)@(traveladvantage\.com|mwrlife\.com)$/i;

  function isPlaceholderEmail(email) {
    const e = String(email || '').trim();
    if (!e) return true;
    return SYSTEM_EMAIL_DOMAINS.test(e) || SHARED_MAILBOXES.test(e);
  }

  function usableEmail(email) {
    if (!email || typeof email !== 'string') return null;
    const e = email.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return null;
    if (isPlaceholderEmail(e)) return null;
    return e;
  }

  function htmlToText(html) {
    const div = document.createElement('div');
    div.innerHTML = String(html || '');
    return (div.textContent || '').replace(/\s+/g, ' ').trim();
  }

  // The extension read this from ZOHODESK.get('ticket'); an overlay is not a
  // widget, so it comes from the API instead.
  //
  // Three things the live API makes necessary here:
  //   - `ticket.description` is frequently null, so the thread text is not a
  //     fallback but the normal path.
  //   - The threads *list* carries only a truncated `summary`; full `content`
  //     only comes from the thread-detail endpoint.
  //   - `isDescriptionThread` is false on every thread in practice, so the
  //     customer's original message is found by taking the oldest inbound
  //     thread (threads come back newest-first), not by that flag.
  async function fetchTicketContext(ticketId) {
    const ticket = await zdGet(`/tickets/${ticketId}`);

    // The contact record is the authoritative source for the customer's address;
    // ticket.email is whatever the channel recorded, which after the Freshdesk
    // migration is often a routing address.
    let contact = null;
    if (ticket.contactId) {
      try { contact = await zdGet(`/contacts/${ticket.contactId}`); } catch (e) { /* optional */ }
    }
    const contactEmail = contact
      ? (usableEmail(contact.email) || usableEmail(contact.secondaryEmail))
      : null;
    const email = contactEmail || usableEmail(ticket.email);
    const contactName = contact
      ? [contact.firstName, contact.lastName].filter(Boolean).join(' ').trim() || null
      : null;

    let description = htmlToText(ticket.description);
    let chatThreadId = null;

    try {
      const threads = await zdGet(`/tickets/${ticketId}/threads?limit=10`);
      const list = (threads && threads.data) || [];
      const chat = list.find((t) => t.channel === 'ONLINE_CHAT');
      chatThreadId = chat ? chat.id : null;
      if (list.length) {
        const inbound = list.filter((t) => t.direction === 'in');
        const pick = (inbound.length ? inbound : list)[(inbound.length ? inbound : list).length - 1];
        const detail = await zdGet(`/tickets/${ticketId}/threads/${pick.id}`);
        const threadText = htmlToText(detail.content || detail.summary || '');
        if (threadText) description = description ? description + '\n\n' + threadText : threadText;
      }
    } catch (e) {
      console.warn('[ta] thread fetch failed, using ticket fields only:', e.message);
    }

    // Booking refs sit near the top of the message; the tail is quoted history
    // and signatures. Capping keeps the extraction call cheap and focused.
    if (description.length > 4000) description = description.slice(0, 4000);

    return {
      subject: ticket.subject || '', description, ticket, email, contactName, chatThreadId,
      contactFirstName: contact ? (contact.firstName || null) : null,
      contactLastName: contact ? (contact.lastName || null) : null,
      contactEmailRaw: contact ? (contact.email || null) : (ticket.email || null),
    };
  }

  // ===== RAIL LAYOUT =====
  // TA Booking is the anchor. TA Member, Ticket and Other tickets dock to its
  // left or right edge and slide freely up and down along it: each remembers the
  // height it was dropped at, measured from Booking's top. Panels on the same
  // side never overlap — a lower one is pushed down to sit 10px under the one
  // above it, and drifts back toward its own spot when that one shrinks or
  // collapses. Dragging Booking's header moves everything.
  //
  // #taRail is exactly Booking's box (Booking is its only in-flow child) and the
  // docked cards are absolutely positioned off its edges, so nothing a docked
  // card does — loading, collapsing, moving — can shift Booking.
  //
  // 📌 pins the whole layout: saved in GM storage, restored on every page and
  // ticket, and every drag is locked. Unpinned, changes last the page session.
  const RAIL_LAYOUT_KEY = 'ta_rail_layout';
  const RAIL_SIDES = ['left', 'right', 'bottom'];
  const RAIL_SATELLITES = ['taMemberPanel', 'taTicketPanel', 'taDupPanel'];
  const CARD_WIDTH = 345;
  const DOCK_GAP = 10;
  let railState = null;      // { anchor: {left, top}, docks: {cardId: {side, y}} } — survives rail rebuilds
  let railDrag = null;       // active drag, see startAnchorDrag / startCardDrag
  let railObserver = null;
  // Booking's height when last expanded. Docks are placed as if Booking were
  // full size, so collapsing it moves nothing around it.
  let railBookingFullHeight = 0;

  function defaultRailLayout() {
    return {
      anchor: { left: window.innerWidth - 18 - CARD_WIDTH, top: 80 },
      docks: Object.fromEntries(RAIL_SATELLITES.map((id) => [id, { side: 'left', y: 0 }])),
    };
  }

  // Every satellite gets a valid dock, whatever was saved — a card added in a
  // later version, or a layout saved in an older shape, can never hide a panel.
  function normaliseDocks(docks) {
    const out = {};
    RAIL_SATELLITES.forEach((id) => {
      const d = docks && docks[id];
      out[id] = {
        side: d && RAIL_SIDES.includes(d.side) ? d.side : 'left',
        y: d && Number.isFinite(Number(d.y)) ? Math.round(Number(d.y)) : 0,
      };
    });
    return out;
  }

  function getPinnedLayout() {
    try {
      const v = JSON.parse(GM_getValue(RAIL_LAYOUT_KEY, 'null'));
      return v && v.anchor && v.docks
        ? { anchor: { left: Number(v.anchor.left), top: Number(v.anchor.top) }, docks: normaliseDocks(v.docks) }
        : null;
    } catch (e) { return null; }
  }

  // bookingBox is Booking at full size: { left, right, bottom }. Under it (within
  // its column) is the bottom stack; anywhere else, the nearer side.
  function dockSideFor(x, y, bookingBox) {
    if (x >= bookingBox.left && x <= bookingBox.right && y > bookingBox.bottom) return 'bottom';
    return x < (bookingBox.left + bookingBox.right) / 2 ? 'left' : 'right';
  }

  // Tops for the cards on one side: in y order (ties keep panel order), each at
  // its own y unless that would overlap the card above, in which case it sits
  // DOCK_GAP below it.
  function resolveStack(entries) {
    const order = entries.map((e, i) => Object.assign({ i }, e)).sort((a, b) => a.y - b.y || a.i - b.i);
    const tops = {};
    let floor = -Infinity;
    order.forEach((e) => {
      const top = Math.max(e.y, floor);
      tops[e.id] = top;
      floor = top + e.h + DOCK_GAP;
    });
    return tops;
  }

  // Booking's header must stay grabbable whatever the window does; docked cards
  // may hang off-screen if that is where the agent put them.
  function clampAnchor(a) {
    return {
      left: Math.max(60 - CARD_WIDTH, Math.min(window.innerWidth - 60, a.left)),
      top: Math.max(0, Math.min(window.innerHeight - 40, a.top)),
    };
  }

  // Positions everything from railState. Cheap and idempotent: run after any
  // render, collapse, drag step, resize, or tab show. While a card is being
  // dragged its placeholder takes its place in the stack, so the push-down is
  // previewed live.
  function layoutRail() {
    const rail = document.getElementById('taRail');
    if (!rail || !railState) return;
    railState.anchor = clampAnchor(railState.anchor);
    rail.style.left = railState.anchor.left + 'px';
    rail.style.top = railState.anchor.top + 'px';
    const booking = document.getElementById('taBookingPanel');
    if (booking && !booking.classList.contains('ta-collapsed')) railBookingFullHeight = booking.offsetHeight;
    const dragging = railDrag && railDrag.kind === 'card' ? railDrag : null;
    RAIL_SIDES.forEach((side) => {
      const entries = [];
      RAIL_SATELLITES.forEach((id) => {
        const dock = railState.docks[id];
        if (!dock || dock.side !== side) return;
        const el = dragging && dragging.id === id ? dragging.placeholder : document.getElementById(id);
        if (el) entries.push({ id, y: dock.y, h: el.offsetHeight, el });
      });
      if (side === 'bottom') {
        // Straight down under Booking, in dock order, no gaps of their own.
        let top = railBookingFullHeight + DOCK_GAP;
        entries.map((e, i) => Object.assign({ i }, e)).sort((a, b) => a.y - b.y || a.i - b.i).forEach((e) => {
          e.el.style.left = '0px';
          e.el.style.top = top + 'px';
          top += e.h + DOCK_GAP;
        });
        return;
      }
      const tops = resolveStack(entries);
      entries.forEach((e) => {
        // Left docks hug Booking's edge even when collapsed (narrower); right
        // docks sit off Booking's full width.
        e.el.style.left = (side === 'left' ? -(e.el.offsetWidth + DOCK_GAP) : CARD_WIDTH + DOCK_GAP) + 'px';
        e.el.style.top = tops[e.id] + 'px';
      });
    });
  }

  function syncRailPinUi() {
    const pinned = !!getPinnedLayout();
    const btn = document.getElementById('taRailPin');
    if (btn) {
      btn.title = pinned ? 'Unpin the layout — panels can be moved again' : 'Pin the layout where it is';
      btn.style.opacity = pinned ? '1' : '0.35';
      btn.style.filter = pinned ? 'none' : 'grayscale(1)';
    }
    document.querySelectorAll('[data-ta-rail-handle]').forEach((h) => { h.style.cursor = pinned ? 'default' : 'move'; });
  }

  function toggleRailPin() {
    if (!railState) return;
    if (getPinnedLayout()) {
      GM_setValue(RAIL_LAYOUT_KEY, 'null');   // unpinning leaves everything where it is
    } else {
      GM_setValue(RAIL_LAYOUT_KEY, JSON.stringify({
        anchor: { left: Math.round(railState.anchor.left), top: Math.round(railState.anchor.top) },
        docks: railState.docks,
      }));
    }
    syncRailPinUi();
  }

  function wireRailHandle(header, cardId) {
    header.setAttribute('data-ta-rail-handle', '');
    header.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || railDrag || getPinnedLayout()) return;
      if (e.target.closest('button, a, input, select, textarea')) return;
      e.preventDefault();
      if (cardId === 'taBookingPanel') startAnchorDrag(e);
      else startCardDrag(cardId, e);
    });
  }

  function startAnchorDrag(e) {
    railDrag = { kind: 'anchor', ox: e.clientX - railState.anchor.left, oy: e.clientY - railState.anchor.top };
  }

  function startCardDrag(cardId, e) {
    const rail = document.getElementById('taRail');
    const card = document.getElementById(cardId);
    if (!rail || !card) return;
    const r = card.getBoundingClientRect();
    // Full-size, so the push-down it previews is the push-down the drop causes.
    const placeholder = document.createElement('div');
    placeholder.id = 'taDockPlaceholder';
    placeholder.style.cssText = `position:absolute;width:${CARD_WIDTH}px;height:${Math.max(40, r.height)}px;box-sizing:border-box;`
      + `border:2px dashed ${THEME.primary};border-radius:${THEME.radius};background:rgba(111,66,193,0.07);`;
    rail.appendChild(placeholder);
    railDrag = {
      kind: 'card', id: cardId, card, placeholder,
      from: Object.assign({}, railState.docks[cardId]),
      ox: e.clientX - r.left, oy: e.clientY - r.top,
    };
    // Lifted: follows the cursor above everything and lets the pointer see
    // through it.
    Object.assign(card.style, {
      position: 'fixed', left: r.left + 'px', top: r.top + 'px',
      zIndex: '999999', opacity: '0.85', pointerEvents: 'none',
    });
    layoutRail();
  }

  function moveCardDrag(e) {
    const { card, id } = railDrag;
    const left = e.clientX - railDrag.ox;
    const top = e.clientY - railDrag.oy;
    card.style.left = left + 'px';
    card.style.top = top + 'px';
    const booking = document.getElementById('taBookingPanel');
    if (!booking) return;
    const b = booking.getBoundingClientRect();
    const box = { left: b.left, right: b.left + CARD_WIDTH, bottom: b.top + railBookingFullHeight };
    const side = dockSideFor(e.clientX, e.clientY, box);
    if (side === 'bottom') {
      // Order in the stack comes from where the cursor is against the cards
      // already there; renumber so the stored order matches what is on screen.
      const others = RAIL_SATELLITES
        .filter((other) => other !== id && railState.docks[other].side === 'bottom')
        .sort((p, q) => railState.docks[p].y - railState.docks[q].y);
      const index = others.filter((other) => {
        const r = document.getElementById(other).getBoundingClientRect();
        return r.top + r.height / 2 < e.clientY;
      }).length;
      others.splice(index, 0, id);
      others.forEach((other, i) => { railState.docks[other] = { side: 'bottom', y: i }; });
    } else {
      railState.docks[id] = { side, y: Math.round(top - b.top) };
    }
    layoutRail();
  }

  function endCardDrag(cancelled) {
    const { card, placeholder, id, from } = railDrag;
    railDrag = null;
    if (cancelled) railState.docks[id] = from;
    placeholder.remove();
    Object.assign(card.style, { position: 'absolute', zIndex: '', opacity: '', pointerEvents: '' });
    layoutRail();
  }

  function cancelRailDrag() {
    if (!railDrag) return;
    if (railDrag.kind === 'card') endCardDrag(true);
    else railDrag = null;
  }

  // Registered once for the page, not per rail build — per-call document
  // listeners (as the modal helper does) pile up every time the rail rebuilds.
  function installRailDrag() {
    document.addEventListener('mousemove', (e) => {
      if (!railDrag) return;
      if (!document.getElementById('taRail')) { railDrag = null; return; }
      if (railDrag.kind === 'anchor') {
        railState.anchor = { left: e.clientX - railDrag.ox, top: e.clientY - railDrag.oy };
        layoutRail();
      } else {
        moveCardDrag(e);
      }
    });
    document.addEventListener('mouseup', () => {
      if (!railDrag) return;
      if (railDrag.kind === 'card') endCardDrag(false);
      else railDrag = null;
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') cancelRailDrag(); }, true);
    window.addEventListener('blur', cancelRailDrag);
    window.addEventListener('resize', layoutRail);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) layoutRail(); });
  }

  // ===== PANELS =====
  // Four independent collapsible cards in one rail: TA Booking, TA Member,
  // Ticket, Other tickets. Member and Other tickets deliberately do NOT live inside the
  // booking card — both have to work on tickets where no booking reference was
  // ever found, which is exactly when an agent most needs them. Giving each its
  // own card also means a booking lookup in flight no longer blanks the member
  // it already resolved.
  function buildCard(id, titleText, color) {
    const card = document.createElement('div');
    card.id = id;
    card.className = 'ta-card ta-fresh';
    card.style.cssText = `width:${CARD_WIDTH}px;box-sizing:border-box;background:#fff;border-radius:${THEME.radius};box-shadow:${THEME.shadow};display:flex;flex-direction:column;flex-shrink:0;max-height:calc(100vh - 40px);`;

    const header = document.createElement('div');
    header.className = 'ta-card-header';
    header.style.cssText = `padding:9px 13px;border-bottom:1px solid ${THEME.border};display:flex;justify-content:space-between;align-items:center;flex-shrink:0;`;
    const titleWrap = document.createElement('span');
    titleWrap.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-right:8px;';
    const title = document.createElement('span');
    title.id = id + 'Title';
    title.style.cssText = `font-weight:600;font-size:13px;color:${color};`;
    title.textContent = titleText;
    // Shown only while collapsed — see setCardSummary.
    const summary = document.createElement('span');
    summary.id = id + 'Summary';
    summary.className = 'ta-card-summary';
    summary.style.cssText = `font-size:12px;font-weight:500;color:${THEME.text};`;
    titleWrap.appendChild(title);
    titleWrap.appendChild(summary);
    const controls = document.createElement('span');
    controls.id = id + 'Controls';
    controls.style.cssText = 'flex-shrink:0;white-space:nowrap;';
    const collapse = document.createElement('button');
    collapse.textContent = '–';
    collapse.style.cssText = 'background:none;border:none;font-size:16px;color:#aaa;cursor:pointer;';
    controls.appendChild(collapse);
    header.appendChild(titleWrap);
    header.appendChild(controls);

    const body = document.createElement('div');
    body.id = id + 'Body';
    body.style.cssText = 'flex:1;overflow-y:auto;padding:11px 13px;';

    // `collapsed` is the state to move to; collapseAllCards drives it too.
    card._setCollapsed = (collapsed) => {
      body.style.display = collapsed ? 'none' : 'block';
      collapse.textContent = collapsed ? '+' : '–';
      card.classList.toggle('ta-collapsed', collapsed);
    };
    collapse.onclick = () => {
      card._setCollapsed(body.style.display !== 'none');
      layoutRail();
    };

    card.appendChild(header);
    card.appendChild(body);
    return { card, header, body, controls };
  }

  // One click folds every card; when all are already folded it opens them again.
  const RAIL_CARD_IDS = ['taBookingPanel', 'taMemberPanel', 'taTicketPanel', 'taDupPanel'];
  function toggleCollapseAll() {
    const cards = RAIL_CARD_IDS.map((id) => document.getElementById(id)).filter(Boolean);
    const collapse = cards.some((c) => !c.classList.contains('ta-collapsed'));
    cards.forEach((c) => c._setCollapsed(collapse));
    layoutRail();
  }

  // The one line a collapsed card shows after its title.
  function setCardSummary(cardId, text) {
    const el = document.getElementById(cardId + 'Summary');
    if (!el) return;
    el.textContent = text ? ' · ' + text : '';
    el.title = text || '';
  }

  function injectPanels() {
    // Self-healing rather than a bare existence check: if the rail survived but a
    // card inside it did not, rebuild the whole thing. A half-built rail used to
    // be unrecoverable, and because checkTicketChange keys off the booking card
    // it re-entered loadTicket every tick — a silent request loop.
    ensureStyles();
    const existing = document.getElementById('taRail');
    const intact = existing
      && document.getElementById('taBookingPanel')
      && document.getElementById('taMemberPanel')
      && document.getElementById('taTicketPanel')
      && document.getElementById('taDupPanel');
    if (intact) return;
    if (existing) existing.remove();

    const rail = document.createElement('div');
    rail.id = 'taRail';
    // pointer-events:none on the rail: its box is Booking's full width, so with
    // Booking collapsed the empty part would otherwise swallow clicks meant for
    // Desk. The cards opt back in.
    rail.style.cssText = `position:fixed;left:0;top:0;width:${CARD_WIDTH}px;z-index:999998;font-family:${THEME.font};pointer-events:none;`;

    const booking = buildCard('taBookingPanel', 'TA Booking', THEME.primary);
    const pin = document.createElement('button');
    pin.id = 'taRailPin';
    pin.textContent = '📌';
    pin.style.cssText = 'background:none;border:none;font-size:13px;cursor:pointer;margin-right:4px;';
    pin.onclick = toggleRailPin;
    booking.controls.insertBefore(pin, booking.controls.firstChild);

    const gear = document.createElement('button');
    gear.textContent = '⚙';
    gear.title = 'Set backend key';
    gear.style.cssText = 'background:none;border:none;font-size:14px;color:#bbb;cursor:pointer;margin-right:4px;';
    gear.onclick = () => promptForSecret(true);
    booking.controls.insertBefore(gear, pin.nextSibling);
    const all = document.createElement('button');
    all.textContent = '⇕';
    all.title = 'Collapse / expand all cards';
    all.style.cssText = 'background:none;border:none;font-size:14px;color:#bbb;cursor:pointer;margin-right:4px;';
    all.onclick = toggleCollapseAll;
    booking.controls.insertBefore(all, gear.nextSibling);
    booking.body.innerHTML = `<div style="color:${THEME.subtle};font-size:13px;">Loading…</div>`;

    const member = buildCard('taMemberPanel', 'TA Member', '#007bff');
    const ticket = buildCard('taTicketPanel', 'Ticket', THEME.info);

    const dups = buildCard('taDupPanel', 'Other tickets', '#b8860b');
    const refresh = document.createElement('button');
    refresh.textContent = '⟳';
    refresh.title = 'Re-run the search';
    refresh.style.cssText = 'background:none;border:none;font-size:13px;color:#bbb;cursor:pointer;margin-right:4px;';
    refresh.onclick = () => loadDuplicates(true);
    dups.controls.insertBefore(refresh, dups.controls.firstChild);
    dups.body.id = 'taDuplicates';

    rail.appendChild(booking.card);

    railState = getPinnedLayout() || railState || defaultRailLayout();
    railState.docks = normaliseDocks(railState.docks);
    const cards = { taMemberPanel: member, taTicketPanel: ticket, taDupPanel: dups };
    Object.keys(cards).forEach((id) => {
      cards[id].card.style.position = 'absolute';
      rail.appendChild(cards[id].card);
      wireRailHandle(cards[id].header, id);
    });
    wireRailHandle(booking.header, 'taBookingPanel');

    document.body.appendChild(rail);
    layoutRail();   // also forces a style pass, so the cards are rendered solid first
    syncRailPinUi();
    // Dropping `ta-fresh` after that first pass starts the 5-second fade clock.
    setTimeout(() => rail.querySelectorAll('.ta-fresh').forEach((c) => c.classList.remove('ta-fresh')), 50);
    // A docked card changing height can push the ones below it. The overlay's
    // own renders call layoutRail synchronously; the observer covers size
    // changes nothing of ours announces. It alone is not enough: it only
    // delivers on rendering frames, and a background tab gets none.
    if (railObserver) railObserver.disconnect();
    if (typeof ResizeObserver === 'function') {
      railObserver = new ResizeObserver(() => layoutRail());
      [booking, member, ticket, dups].forEach((c) => railObserver.observe(c.card));
    }
    // A rail rebuilt mid-ticket (the self-heal path) gets its member and ticket
    // cards filled immediately; without this they would stay blank until the
    // next render.
    renderMemberPanel();
    renderTicketPanel();
  }

  function panelBody() {
    return document.getElementById('taBookingPanelBody');
  }

  function memberBody() {
    return document.getElementById('taMemberPanelBody');
  }

  // The booking card can be showing a transient message while the member card
  // still holds a member resolved for the previous ticket, so every booking
  // render goes through here too — both cards are redrawn from the same state.
  function renderPanelMessage(html) {
    const body = panelBody();
    if (body) body.innerHTML = html;
    setCardSummary('taBookingPanel', '');
    renderMemberPanel();
    renderTicketPanel();
    layoutRail();
  }

  // The booking card is either working or offering buttons — it does not narrate
  // the steps in between, so every transient state is this one spinner.
  function renderPanelLoading() {
    renderPanelMessage(`<div style="padding:18px 0;text-align:center;">${spinnerHtml(20)}</div>`);
  }

  function renderMemberPanel() {
    const body = memberBody();
    if (!body) return;
    body.innerHTML = '';
    const user = getDisplayUser();
    setCardSummary('taMemberPanel', user && (user.fullName || user.name));
    appendMemberSection(body, user);
  }

  // ===== TICKET PROPERTIES: priority, team, assignee =====
  // All three save the moment they change, through the agent's own session.
  //
  // Measured on the live org (2026-09-17), and the reason every save re-checks
  // what Desk returned instead of trusting the 200:
  //   - PATCH {teamId, assigneeId} with an agent who is NOT in that team answers
  //     200 and silently drops the assignee. So the assignee list only offers the
  //     selected team's members, and a team change that excludes the current
  //     assignee clears them explicitly and says so.
  //   - priority: null clears it; "-None-" is stored as that literal string.
  //   - Light agents cannot be assigned tickets; Zia agents are bots. Neither is
  //     offered, but both still resolve to a name if already assigned.
  let priorityValuesCache = null;
  let priorityValuesLoading = null;
  const deptPeopleCache = {};     // departmentId -> { agents, names, teams, failed? }
  const deptPeopleLoading = {};

  const normPriority = (p) => (p && p !== '-None-' ? p : null);

  function loadPriorityValues() {
    if (!priorityValuesLoading) {
      priorityValuesLoading = zdGet('/organizationFields?module=tickets').then((res) => {
        const field = ((res && res.data) || []).find((f) => f.apiName === 'priority');
        priorityValuesCache = ((field && field.allowedValues) || [])
          .filter((v) => v.value && v.value !== '-None-')
          .map((v) => ({ value: v.value, color: v.colorCode || null }));
      }).catch((err) => {
        console.warn('[ta] priority values unavailable:', err.message);
        priorityValuesCache = ['Low', 'Medium', 'High', 'Urgent'].map((value) => ({ value, color: null }));
      });
    }
    return priorityValuesLoading;
  }

  function loadDeptPeople(departmentId) {
    if (!deptPeopleLoading[departmentId]) {
      deptPeopleLoading[departmentId] = (async () => {
        const agents = [];
        const names = {};
        for (let from = 1; from < 5000; from += 100) {
          const res = await zdGet(`/agents?limit=100&from=${from}&status=ACTIVE&departmentIds=${encodeURIComponent(departmentId)}`);
          const page = (res && res.data) || [];
          page.forEach((a) => {
            const name = a.name || [a.firstName, a.lastName].filter(Boolean).join(' ') || a.emailId || String(a.id);
            names[String(a.id)] = name;
            if (!a.isLightAgent && !a.isZiaAgent && a.isConfirmed !== false) agents.push({ id: String(a.id), name });
          });
          if (page.length < 100) break;
        }
        agents.sort((x, y) => x.name.localeCompare(y.name));
        const teamsRes = await zdGet(`/departments/${encodeURIComponent(departmentId)}/teams`);
        const teams = ((teamsRes && teamsRes.teams) || [])
          .map((t) => ({ id: String(t.id), name: t.name, agentIds: new Set((t.agents || []).map(String)) }))
          .sort((x, y) => x.name.localeCompare(y.name));
        deptPeopleCache[departmentId] = { agents, names, teams };
      })().catch((err) => {
        console.warn('[ta] agents/teams unavailable:', err.message);
        deptPeopleCache[departmentId] = { agents: [], names: {}, teams: [], failed: err.message };
      });
    }
    return deptPeopleLoading[departmentId];
  }

  // Custom picklist "Ticket Type" (cf_ticket_type). Every ticket the overlay opens
  // is a reservation unless an agent already chose another type.
  const TICKET_TYPE_RESERVATION = 'Reservation';
  const ticketTypeChecked = new Set();
  async function ensureTicketType(ticketId, current) {
    if (ticketTypeChecked.has(ticketId)) return;
    ticketTypeChecked.add(ticketId);
    if (current && current !== 'None' && current !== '-None-') return;
    try {
      await zdPatch(`/tickets/${ticketId}`, { cf: { cf_ticket_type: TICKET_TYPE_RESERVATION } });
    } catch (err) {
      ticketTypeChecked.delete(ticketId);
      console.warn('[ta] ticket type not set:', err.message);
    }
  }

  // Saves, then reports what Desk actually kept — the caller compares.
  async function saveTicketProps(ticketId, patch) {
    let live = await zdPatch(`/tickets/${ticketId}`, patch);
    if (!live || !live.id) live = await zdGet(`/tickets/${ticketId}`);
    const meta = ticketMetaCache[ticketId];
    if (meta) {
      meta.priority = live.priority || null;
      meta.teamId = live.teamId || null;
      meta.assigneeId = live.assigneeId || null;
    }
    return live;
  }

  function renderTicketProps(container, ticketId) {
    const meta = ticketMetaCache[ticketId];
    const people = meta && meta.departmentId ? deptPeopleCache[meta.departmentId] : null;
    const key = [ticketId, meta ? `${meta.priority}|${meta.teamId}|${meta.assigneeId}` : '-',
      people ? 'p' : '-', priorityValuesCache ? 'v' : '-'].join('#');
    if (container.dataset.key === key) return;
    if (container.contains(document.activeElement)) return;
    container.dataset.key = key;

    const refresh = () => { if (isCurrentTicket(ticketId)) renderTicketPanel(); };
    if (!priorityValuesCache) loadPriorityValues().then(refresh);
    if (meta && meta.departmentId && !people) loadDeptPeople(meta.departmentId).then(refresh);
    if (!meta || !priorityValuesCache || !people) {
      container.innerHTML = `<div style="padding:6px 0;text-align:center;">${spinnerHtml(14)}</div>`;
      return;
    }

    const priority = normPriority(meta.priority);
    const prioColor = (priorityValuesCache.find((v) => v.value === priority) || {}).color;
    const label = (t) => `<span style="font-size:11px;color:${THEME.muted};white-space:nowrap;">${t}</span>`;
    const control = 'width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #d3d8de;border-radius:4px;font-size:12px;background:#fff;color:' + THEME.text + ';';
    container.innerHTML = `
      <div style="display:grid;grid-template-columns:auto 1fr;gap:6px 9px;align-items:center;">
        ${label('Priority')}
        <select id="taPrioSel" style="${control}border-left:4px solid ${prioColor || '#d3d8de'};">
          <option value="">— None —</option>
          ${priorityValuesCache.map((v) => `<option value="${escapeHtml(v.value)}"${v.value === priority ? ' selected' : ''}>${escapeHtml(v.value)}</option>`).join('')}
        </select>
        ${label('Team')}
        <select id="taTeamSel" style="${control}">
          <option value="">— None —</option>
          ${people.teams.map((t) => `<option value="${escapeHtml(t.id)}"${t.id === String(meta.teamId || '') ? ' selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}
        </select>
        ${label('Assignee')}
        <input id="taAssigneeInput" type="text" autocomplete="off" placeholder="Unassigned" style="${control}" />
      </div>
      ${people.failed ? `<div style="color:${THEME.danger};font-size:11px;margin-top:5px;">Could not load agents: ${escapeHtml(people.failed)}</div>` : ''}`;

    const done = () => {
      if (container.contains(document.activeElement)) document.activeElement.blur();
      container.dataset.key = '';
      refresh();
    };

    const prioSel = document.getElementById('taPrioSel');
    prioSel.onchange = async () => {
      const want = prioSel.value || null;
      prioSel.disabled = true;
      try {
        const live = await saveTicketProps(ticketId, { priority: want });
        if (normPriority(live.priority) !== want) throw new Error(`Desk kept "${normPriority(live.priority) || 'none'}"`);
        showToast(`Priority → ${want || 'none'}`, 'success');
      } catch (err) {
        showToast('Priority not changed: ' + err.message, 'error');
      }
      done();
    };

    const teamSel = document.getElementById('taTeamSel');
    teamSel.onchange = async () => {
      const teamId = teamSel.value || null;
      const team = teamId ? people.teams.find((t) => t.id === teamId) : null;
      const prevAssignee = meta.assigneeId ? String(meta.assigneeId) : null;
      const patch = { teamId };
      // Desk would drop an assignee outside the new team without a word; do it
      // on purpose and tell the agent.
      const clearsAssignee = !!(team && prevAssignee && !team.agentIds.has(prevAssignee));
      if (clearsAssignee) patch.assigneeId = null;
      teamSel.disabled = true;
      try {
        const live = await saveTicketProps(ticketId, patch);
        if (String(live.teamId || '') !== String(teamId || '')) throw new Error('Desk did not keep the team');
        if (!clearsAssignee && String(live.assigneeId || '') !== String(prevAssignee || '')) {
          showToast(`Team → ${team ? team.name : 'none'}, but Desk removed the assignee.`, 'warning');
        } else if (clearsAssignee) {
          showToast(`Team → ${team.name}. ${people.names[prevAssignee] || 'The assignee'} isn't in it, so the ticket is now unassigned.`, 'warning', 6000);
        } else {
          showToast(`Team → ${team ? team.name : 'none'}`, 'success');
        }
      } catch (err) {
        showToast('Team not changed: ' + err.message, 'error');
      }
      done();
    };

    wireAssigneeSearch(document.getElementById('taAssigneeInput'), ticketId, meta, people, done);
  }

  // Type-to-search over the department's assignable agents, narrowed to the
  // selected team's members. The list is position:fixed so the card's own
  // scroll area cannot clip it.
  function wireAssigneeSearch(input, ticketId, meta, people, done) {
    const currentName = () => (meta.assigneeId ? (people.names[String(meta.assigneeId)] || 'Assigned (unknown agent)') : '');
    input.value = currentName();

    // One shared list on <body>, re-bound to whichever input is current, so card
    // rebuilds cannot leave orphaned lists behind.
    let list = document.getElementById('taAssigneeList');
    if (!list) {
      list = document.createElement('div');
      list.id = 'taAssigneeList';
      list.style.cssText = `position:fixed;display:none;z-index:1000002;max-height:220px;overflow-y:auto;background:#fff;`
        + `border:1px solid #d3d8de;border-radius:5px;box-shadow:0 6px 20px rgba(0,0,0,.18);font-family:${THEME.font};font-size:12px;`;
      document.body.appendChild(list);
    }
    list.style.display = 'none';

    let matches = [];
    let active = 0;
    const candidates = () => {
      const team = meta.teamId ? people.teams.find((t) => t.id === String(meta.teamId)) : null;
      return team ? people.agents.filter((a) => team.agentIds.has(a.id)) : people.agents;
    };
    const draw = () => {
      const q = input.value.trim().toLowerCase();
      const pool = candidates();
      const filtered = q && q !== currentName().toLowerCase() ? pool.filter((a) => a.name.toLowerCase().includes(q)) : pool;
      matches = [{ id: null, name: '— Unassigned —' }].concat(filtered);
      active = Math.min(active, matches.length - 1);
      const r = input.getBoundingClientRect();
      Object.assign(list.style, { display: 'block', left: r.left + 'px', top: (r.bottom + 2) + 'px', width: Math.max(r.width, 200) + 'px' });
      list.innerHTML = matches.map((m, i) =>
        `<div data-i="${i}" style="padding:5px 9px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`
        + `${i === active ? 'background:#eef2ff;' : ''}${m.id === null ? `color:${THEME.muted};` : ''}`
        + `${String(m.id || '') === String(meta.assigneeId || '') ? 'font-weight:600;' : ''}">${escapeHtml(m.name)}</div>`).join('')
        + (filtered.length ? '' : `<div style="padding:5px 9px;color:${THEME.subtle};">No matching agent${meta.teamId ? ' in this team' : ''}</div>`);
    };
    const close = () => { list.style.display = 'none'; };

    const pick = async (m) => {
      close();
      input.disabled = true;
      try {
        const live = await saveTicketProps(ticketId, { assigneeId: m.id });
        if (String(live.assigneeId || '') !== String(m.id || '')) throw new Error('Desk did not keep the assignee');
        showToast(m.id ? `Assigned to ${m.name}` : 'Unassigned', 'success');
      } catch (err) {
        showToast('Assignee not changed: ' + err.message, 'error');
      }
      done();
    };

    input.addEventListener('focus', () => { input.select(); active = 0; draw(); });
    input.addEventListener('input', () => { active = 0; draw(); });
    input.addEventListener('blur', () => { setTimeout(() => { close(); if (input.isConnected && !input.disabled) input.value = currentName(); }, 150); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { active = Math.min(active + 1, matches.length - 1); draw(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { active = Math.max(active - 1, 0); draw(); e.preventDefault(); }
      else if (e.key === 'Enter') { if (matches[active]) pick(matches[active]); e.preventDefault(); }
      else if (e.key === 'Escape') { input.blur(); e.preventDefault(); }
    });
    // mousedown, not click: it fires before the input's blur closes the list.
    // Assigned, not added, so re-binding replaces the previous input's handler.
    list.onmousedown = (e) => {
      const row = e.target.closest('[data-i]');
      if (!row) return;
      e.preventDefault();
      pick(matches[Number(row.dataset.i)]);
    };
  }

  // Actions on the Desk ticket itself, as opposed to the booking or the member.
  // Redrawn alongside the booking card because the rename is built from the
  // booking's references; a reason already typed survives the redraw (a member
  // pick re-renders everything) but not a move to another ticket.
  let ticketPanelFor = null;
  function renderTicketPanel() {
    const body = document.getElementById('taTicketPanelBody');
    if (!body) return;
    const prev = document.getElementById('taIssueReason');
    const keep = prev && ticketPanelFor === currentTicketId ? prev.value : '';
    ticketPanelFor = currentTicketId;

    // Two parts. Properties are rebuilt only when what they show changes, and
    // never under a focused control — this card is redrawn on every booking
    // redraw, which would otherwise close an open assignee search mid-typing.
    let props = document.getElementById('taTicketProps');
    let renameBox = document.getElementById('taTicketRename');
    if (!props || !renameBox) {
      body.innerHTML = `<div id="taTicketProps"></div>`
        + `<div id="taTicketRename" style="margin-top:10px;padding-top:9px;border-top:1px dashed ${THEME.border};"></div>`;
      props = document.getElementById('taTicketProps');
      renameBox = document.getElementById('taTicketRename');
    }
    renderTicketProps(props, currentTicketId);

    renameBox.innerHTML = `
      <div style="font-size:11px;color:${THEME.muted};margin-bottom:5px;">Rename subject</div>
      <div style="display:flex;gap:5px;">
        <input id="taIssueReason" type="text" placeholder="Subject…" style="flex:1;min-width:0;padding:6px 8px;border:1px solid #d3d8de;border-radius:4px;font-size:12px;color:${THEME.text};" />
        <button id="taRenameBtn" style="flex:0 0 auto;padding:6px 9px;border:1px solid ${THEME.primary};border-radius:4px;background:#fff;color:${THEME.primary};font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;">✏️ Rename</button>
      </div>
      <div id="taRenamePreview" style="font-size:10px;color:${THEME.muted};margin-top:4px;word-break:break-word;"></div>`;
    document.getElementById('taIssueReason').value = keep;

    // The ticket number is always in the title; the subject joins it collapsed.
    const meta = ticketMetaCache[currentTicketId] || {};
    const titleEl = document.getElementById('taTicketPanelTitle');
    if (titleEl) titleEl.textContent = meta.ticketNumber ? `Ticket #${meta.ticketNumber}` : 'Ticket';
    setCardSummary('taTicketPanel', meta.subject);

    const bd = ticketBookingCache[currentTicketId];
    wireRenameSubject((bd && bd.booking) || {}, currentTicketId);
  }

  // TA's AI-reconfirmation status chip. Kept byte-identical to the
  // TA_Zoho_beta widget version so both panels read the same.
  function renderAiReconfirmBadge(r) {
    if (!r) return '';
    if (typeof r === 'string') return r;
    const palette = {
      confirmed: { bg: '#d4edda', fg: '#155724', icon: '✓' },
      failed:    { bg: '#f8d7da', fg: '#721c24', icon: '✗' },
      initiated: { bg: '#fff3cd', fg: '#856404', icon: '🕐' },
    };
    const c = palette[r.status] || palette.initiated;
    const dateSuffix = r.date ? ' · ' + r.date : '';
    const titleAttr = (r.title || 'AI Reconfirmation').replace(/"/g, '&quot;');
    return `<span style="display:inline-block;padding:3px 10px;border-radius:10px;background:${c.bg};color:${c.fg};font-size:13px;font-weight:600;" title="${titleAttr}">${c.icon} ${r.title || 'AI Reconfirmation'}${dateSuffix}</span>`;
  }

  // One colour rule for every TA status string the panel shows — booking status,
  // reservation list, AI reconfirmation attempts.
  function statusColor(status) {
    const s = String(status || '').toLowerCase();
    return s.includes('confirm') ? THEME.success
         : s.includes('cancel')  ? '#6c757d'
         : s.includes('fail')    ? THEME.danger : '#007bff';
  }

  const PENDING_YELLOW = '#c99a00';   // legible on white; pure #ffc107 is not

  // TA's list says Confirm / Pending / Cancel(led). Only the states an agent must
  // act on are coloured: a confirmed booking is the normal case and stays plain.
  function renderBookingStatus(raw) {
    const s = String(raw || '').toLowerCase();
    if (s.includes('cancel')) return `<span style="color:${THEME.danger};font-weight:700;">Cancelled</span>`;
    if (s.includes('pend'))   return `<span style="color:${PENDING_YELLOW};">Pending</span>`;
    if (s.includes('confirm')) return 'Confirmed';
    return escapeHtml(raw);
  }

  function renderDaysUntil(days) {
    const plural = (n) => `${n} day${n === 1 ? '' : 's'}`;
    if (days === 0) return `<span style="color:${THEME.danger};font-weight:700;">Today</span>`;
    if (days < 0)   return `<span style="color:${PENDING_YELLOW};">Passed (${plural(-days)})</span>`;
    return plural(days);
  }

  function smallTag(text, bg, fg, title) {
    return `<span title="${escapeHtml(title || '')}" style="display:inline-block;padding:1px 7px;border-radius:8px;background:${bg};color:${fg};font-size:11px;font-weight:600;">${escapeHtml(text)}</span>`;
  }

  // Refundability comes from TA's Refundable column, never from the policy
  // sentence: that is in the supplier's language (French, Spanish, Japanese…).
  // The date is the one stable part of it — when the penalty starts. Either a
  // date or a small tag; hovering either shows the policy as the supplier wrote it.
  function renderCxl(booking, details) {
    const policy = (details && details.cancellationPolicy) || '';
    const refundable = String(booking.refundable || '').trim().toLowerCase();
    if (refundable === 'no') return smallTag('Non-refundable', '#f8d7da', '#721c24', policy);
    if (details && details.cancellationDeadline) {
      return `<span title="${escapeHtml(policy)}">${escapeHtml(details.cancellationDeadline)}</span>`;
    }
    if (refundable === 'yes') return smallTag('Refundable', '#e9ecef', '#495057', policy);
    return null;
  }

  // Labelled the way TA's own AI Booking Reconfirmation popup labels them.
  const AI_RECONF_FIELDS = [
    ['at', 'Updated At'], ['pocName', 'POC Name'], ['pocDepartment', 'Department'],
    ['hcn', 'HCN'], ['channel', 'Channel'], ['updatedBy', 'Updated By'],
    ['pocContact', 'Contact'], ['remark', 'Remark'], ['reason', 'Reason'],
  ];

  function renderAiReconfEntries(entries) {
    if (!entries.length) return `<div style="color:${THEME.subtle};font-size:11px;padding:4px 0;">No reconfirmation detail in TA.</div>`;
    return entries.map((e) => {
      const label = e.status === 'sent_zeal' ? 'Initiated'
        : String(e.status || '—').replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
      const lines = AI_RECONF_FIELDS.filter(([k]) => e[k]).map(([k, l]) =>
        `<tr><th style="padding:1px 6px 1px 0;text-align:left;color:${THEME.muted};font-weight:500;white-space:nowrap;vertical-align:top;">${l}</th>`
        + `<td style="padding:1px 0;color:${THEME.text};word-break:break-word;">${escapeHtml(e[k])}</td></tr>`).join('');
      return `<div style="border:1px solid ${THEME.border};border-radius:5px;padding:6px 8px;margin-top:6px;font-size:11px;">
        <div style="display:flex;justify-content:space-between;gap:6px;margin-bottom:${lines ? '3px' : '0'};">
          <span style="font-weight:600;color:${statusColor(e.status)};">${escapeHtml(label)}</span>
          ${e.emailSent ? `<span style="color:${THEME.muted};" title="Email sent">✉ sent</span>` : ''}
        </div>
        ${lines ? `<table style="border-collapse:collapse;">${lines}</table>` : ''}
      </div>`;
    }).join('');
  }

  // TA admin shows this in a popup when its AI Reconfirmation button is clicked;
  // here the badge toggles the same detail open under the booking table.
  function wireAiReconfirmation(bookingId) {
    const btn = document.getElementById('taAiReconfBtn');
    const box = document.getElementById('taAiReconfDetail');
    if (!btn || !box || !bookingId) return;
    btn.onclick = async () => {
      if (box.style.display !== 'none') { box.style.display = 'none'; return; }
      box.style.display = 'block';
      if (aiReconfCache[bookingId]) { box.innerHTML = renderAiReconfEntries(aiReconfCache[bookingId]); return; }
      box.innerHTML = `<div style="padding:8px 0;text-align:center;">${spinnerHtml(16)}</div>`;
      let res;
      try { res = await api.aiReconfirmation(bookingId); } catch (err) { res = { ok: false, data: { error: err.message } }; }
      if (!box.isConnected) return;   // panel re-rendered while this was in flight
      if (!res.ok) {
        box.innerHTML = `<div style="color:${THEME.subtle};font-size:11px;padding:4px 0;">Could not load reconfirmation detail${res.data && res.data.error ? ': ' + escapeHtml(res.data.error) : ''}.</div>`;
        return;
      }
      aiReconfCache[bookingId] = (res.data && res.data.entries) || [];
      box.innerHTML = renderAiReconfEntries(aiReconfCache[bookingId]);
    };
  }

  function daysUntilCheckIn(checkIn) {
    if (!checkIn) return null;
    const months = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
    const m = checkIn.match(/([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
    if (!m) return null;
    const mi = months[m[1].toLowerCase()];
    if (mi === undefined) return null;
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const ci = new Date(parseInt(m[3], 10), mi, parseInt(m[2], 10));
    return Math.round((ci - now) / 86400000);
  }

  // Why a lookup failed is worth keeping but not worth showing: the card offers
  // the two routes forward instead. The reference is kept because the Change row
  // prefills from it — a stale link is exactly the case an agent re-fetches.
  function noteFailure(text, bookingId) {
    console.warn('[ta] ' + text);
    panelNotice = { text, bookingId: bookingId || null };
  }

  function getDisplayUser() {
    const cached = ticketBookingCache[currentTicketId];
    return panelUserOverride || (cached && cached.user) || null;
  }

  // Row-for-row mirror of TA_Zoho_beta/app/widget.js.
  function renderBookingPanel() {
    const body = panelBody();
    if (!body) return;
    const bd = ticketBookingCache[currentTicketId];
    setCardSummary('taBookingPanel', bd && bd.booking
      ? [bd.booking.internalBookingId, bd.booking.productType].filter(Boolean).join(' · ') : '');

    if (bd && bd.booking) {
      const { booking, details } = bd;
      const cleanSupplierName = (name) => (name || '')
        .replace(/\s*\(\d+\)\s*$/g, '').replace(/\bV\d+\b/gi, '').replace(/\bpackage\b/gi, '').trim();
      const productType = (booking.productType || '').toLowerCase();
      const isHotel  = productType.includes('hotel') || productType.includes('getaway');
      const isFlight = productType.includes('flight');
      const daysUntil = daysUntilCheckIn(booking.checkIn);
      const txt = (v) => escapeHtml(v || '—');
      // The parser's stripHtml turns an empty cell into '—'.
      const hasValue = (v) => !!v && v !== '—';
      const cxl = renderCxl(booking, details);

      const rows = [
        ['Booking ID', txt(booking.internalBookingId)],
        ['Supplier ID', txt(booking.supplierId)],
        ['Type', txt(booking.productType)],
        hasValue(booking.bookingStatus)
          ? ['Status', renderBookingStatus(booking.bookingStatus)] : null,
        ['Supplier', txt(cleanSupplierName(booking.supplierName))],
        isHotel  ? ['Hotel',   txt(details && details.hotelName)] : null,
        isHotel && details && details.hotelPhone ? ['Hotel phone', escapeHtml(details.hotelPhone)] : null,
        booking.mwrRoomType ? ['Room Type', escapeHtml(booking.mwrRoomType)] : null,
        details && details.bedTypes ? ['Bed Types', escapeHtml(details.bedTypes)] : null,
        isFlight ? ['Airline', txt(details && details.departAirline)] : null,
        ['Guest', txt(booking.guestName)],
        ['Check-In', txt(booking.checkIn)],
        ['Check-Out', txt(booking.checkOut)],
        daysUntil !== null ? ['Days until', renderDaysUntil(daysUntil)] : null,
        cxl ? ['Canc. Policy', cxl] : null,
        details && details.arrivalTime ? ['Arrival time', escapeHtml(details.arrivalTime)] : null,
        details && details.requests ? ['Requests', `<span style="color:#5d4037;">${escapeHtml(details.requests)}</span>`] : null,
        booking.aiReconfirmation
          ? ['AI Reconfirm', `<button id="taAiReconfBtn" title="Show the reconfirmation detail from TA" style="background:none;border:none;padding:0;cursor:pointer;">${renderAiReconfirmBadge(booking.aiReconfirmation)}</button>`]
          : null,
      ].filter(Boolean);

      const tableHtml = rows.map(([label, valHtml]) =>
        `<tr><th style="padding:5px 8px;text-align:left;color:${THEME.muted};font-weight:500;width:38%;white-space:nowrap;vertical-align:top;font-size:12px;">${escapeHtml(label)}</th>`
        + `<td style="padding:5px 8px;color:${THEME.text};font-size:13px;">${valHtml}</td></tr>`
      ).join('');

      const detailUrl = booking.detailUrl
        ? (String(booking.detailUrl).indexOf('http') === 0 ? booking.detailUrl : TA_BASE + booking.detailUrl)
        : null;
      const openBookingHtml = detailUrl
        ? `<a href="${escapeHtml(detailUrl)}" target="_blank" rel="noopener" style="display:block;margin-top:8px;padding:7px 10px;border:1px solid ${THEME.primary};border-radius:6px;background:#fff;color:${THEME.primary};font-size:13px;font-weight:600;text-align:center;text-decoration:none;">🔗 Open Booking in TA</a>`
        : '';

      body.innerHTML = `
        <table style="width:100%;border-collapse:collapse;">${tableHtml}</table>
        <div id="taAiReconfDetail" style="display:none;"></div>
        <div style="display:flex;gap:6px;margin-top:10px;">
          <button id="taPostNote" style="flex:1;padding:7px 6px;border:1px solid ${THEME.success};border-radius:5px;background:#fff;color:${THEME.success};font-size:12px;font-weight:600;cursor:pointer;">Post Note</button>
          <button id="taSupplierEmailBtn" style="flex:1;padding:7px 6px;border:1px solid ${THEME.info};border-radius:5px;background:#fff;color:${THEME.info};font-size:12px;font-weight:600;cursor:pointer;">✉ Email supplier</button>
        </div>
        <div style="display:flex;gap:6px;margin-top:6px;">
          <button id="taViewNote" style="flex:1;padding:7px 6px;border:1px solid #d3d8de;border-radius:5px;background:#fff;color:${THEME.text};font-size:12px;cursor:pointer;">View Note</button>
          <button id="taChangeBooking" style="flex:1;padding:7px 6px;border:1px solid #d3d8de;border-radius:5px;background:#fff;color:${THEME.text};font-size:12px;cursor:pointer;">🔍 Change</button>
        </div>
        <div id="taChangeRow" style="display:none;gap:6px;margin-top:8px;">
          <input id="taChangeInput" type="text" placeholder="Booking ID…" style="flex:1;min-width:0;padding:6px 9px;border:1px solid #d3d8de;border-radius:4px;font-size:13px;" />
          <button id="taChangeFetch" style="flex:0 0 auto;padding:6px 10px;border:1px solid #d3d8de;border-radius:4px;background:#fff;cursor:pointer;font-size:12px;">Fetch</button>
        </div>
        ${openBookingHtml}
      `;
      document.getElementById('taPostNote').addEventListener('click', onPostNote);
      document.getElementById('taViewNote').addEventListener('click', onViewNote);
      const supBtn = document.getElementById('taSupplierEmailBtn');
      if (supBtn) supBtn.addEventListener('click', onSupplierEmail);
      wireChangeBooking();
      wireAiReconfirmation(booking.internalBookingId);
    } else {
      // A failed lookup is a starting point, not a dead end: the agent can still
      // look the booking up by hand, and the Member card has already gone looking
      // for the ticket contact on its own. The search field IS the empty state —
      // there is nothing to reveal behind a button when the card holds nothing
      // else. Why the lookup came up empty is console detail (see noteFailure),
      // not something to read on every ticket that simply has no booking.
      body.innerHTML = `
        <div style="display:flex;gap:6px;">
          <input id="taChangeInput" type="text" placeholder="Booking ID…" style="flex:1;min-width:0;padding:7px 9px;border:1px solid #d3d8de;border-radius:4px;font-size:13px;" />
          <button id="taChangeFetch" style="flex:0 0 auto;padding:7px 11px;border:none;border-radius:4px;background:${THEME.primary};color:#fff;font-size:13px;cursor:pointer;">🔍</button>
        </div>`;
      wireChangeBooking();
    }

    renderMemberPanel();
    renderTicketPanel();
    layoutRail();
  }

  // Rebuilds the subject as "bookingId / supplierId / reason" — the Freshdesk
  // convention, which the duplicate search still relies on to match by reference.
  // Only the two references are structural; the reason is optional free text,
  // because the preset list never covered what agents actually needed to write
  // and a rename to the bare references is a useful rename on its own.
  function wireRenameSubject(booking, ticketId) {
    const reason = document.getElementById('taIssueReason');
    const btn = document.getElementById('taRenameBtn');
    const preview = document.getElementById('taRenamePreview');
    if (!reason || !btn || !preview) return;

    // With booking refs the typed text is appended to them; without any it is
    // the whole subject.
    const buildSubject = () =>
      [booking.internalBookingId, booking.supplierId, reason.value.trim()].filter(Boolean).join(' / ');

    const sync = () => {
      const subject = buildSubject();
      btn.disabled = !subject;
      btn.style.opacity = btn.disabled ? '0.5' : '1';
      btn.style.cursor = btn.disabled ? 'not-allowed' : 'pointer';
      preview.textContent = subject ? '→ ' + subject : '';
    };
    reason.oninput = sync;
    sync();

    btn.onclick = async () => {
      if (btn.disabled) return;
      const subject = buildSubject();
      await withButtonLoading(btn, null, async () => {
        try {
          await zdPatch(`/tickets/${ticketId}`, { subject, cf: { cf_ticket_type: TICKET_TYPE_RESERVATION } });
          if (ticketMetaCache[ticketId]) ticketMetaCache[ticketId].subject = subject;
          if (isCurrentTicket(ticketId)) setCardSummary('taTicketPanel', subject);
          showToast('Subject renamed — reload the ticket to see it in Desk.', 'success');
        } catch (err) {
          showToast('Rename failed: ' + err.message, 'error');
        }
      });
      sync();
    };
  }

  // Wires the booking search in both of its shapes: hidden behind 🔍 Change when
  // a booking is already on screen, and standing on its own as the whole empty
  // state, where there is no toggle to wire.
  function wireChangeBooking() {
    const toggle = document.getElementById('taChangeBooking');
    const row = document.getElementById('taChangeRow');
    const input = document.getElementById('taChangeInput');
    const fetchBtn = document.getElementById('taChangeFetch');
    if (!input || !fetchBtn) return;
    input.value = currentBookingId || (panelNotice && panelNotice.bookingId) || '';
    if (toggle && row) {
      toggle.addEventListener('click', () => {
        const open = row.style.display !== 'none';
        row.style.display = open ? 'none' : 'flex';
        if (!open) input.focus();
      });
    }
    const doFetch = async () => {
      const id = input.value.trim();
      if (!id) return;
      const ticketId = currentTicketId;
      await withButtonLoading(fetchBtn, null, async () => {
        const res = await api.booking(id);
        if (!res.ok || !res.data.success) {
          if (isCurrentTicket(ticketId)) showToast('Booking not found: ' + (res.data.error || id), 'error');
          return;
        }
        // The agent picked this booking for ticketId, so it is linked there even
        // if they have since moved on; the panel only follows if they have not.
        ticketBookingCache[ticketId] = res.data.bookingData;
        if (isCurrentTicket(ticketId)) {
          currentBookingId = id;
          renderBookingPanel();
        }
        recordBookingLink(ticketId, id, 'manual');
      });
    };
    fetchBtn.addEventListener('click', doFetch);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doFetch(); });
  }

  // When no booking resolves, the ticket's own contact address is the only handle
  // on who this is, so the member lookup runs automatically rather than waiting
  // for a click. When a booking DOES resolve it already carries its member and
  // this never fires.
  function seedMemberLookupFromTicket() {
    if (panelUserOverride) return false;
    const meta = currentTicketMeta || {};
    // Name is a weaker key than email, but on a migrated ticket whose only
    // address is a routing one it is all there is.
    const query = meta.email || meta.contactName;
    if (!query) return false;
    pendingMemberQuery = query;
    return true;
  }

  // ===== MEMBER SECTION (ported from TA_Zoho_beta/app/widget.js) =====
  // The card header supplies the title and the separation, so the section
  // itself is bare — it is the whole body of the TA Member card.
  function appendMemberSection(container, user) {
    const sec = document.createElement('div');
    let emptyMsg = null;   // set in the no-member branch; hidden while a quiet lookup runs

    if (user) {
      // Only PRIMARY members get customer-login / view URLs — secondaries use an
      // editTraveler() handler in TA's UI, so webadminCustomerLogin/{id} would hit
      // the wrong record. bookingData.user is always primary, so absent type =
      // primary.
      const isPrimary = !user.type || user.type === 'primary';
      // profileLink is derivable from the id; the LOGIN url is NOT. TA's real
      // one is /webadminCustomerLogin/<opaque token>, not the numeric id, so it
      // can only come from the member's own profile page (parseUserHtml reads it).
      // Synthesising it from the id produced a link to nothing — and only on
      // members resolved by search, which is why it looked intermittent.
      if (isPrimary && user.id && !user.profileLink) user.profileLink = `${TA_BASE}/admin/account/viewCustomer/${user.id}`;

      const tabBar = document.createElement('div');
      tabBar.style.cssText = `display:flex;border-bottom:1px solid ${THEME.border};margin-bottom:8px;`;
      const makeTabBtn = (label, active) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.style.cssText = `flex:1;padding:6px;border:none;border-bottom:2px solid ${active ? '#007bff' : 'transparent'};background:${active ? '#f8f8f8' : 'transparent'};font-size:12px;font-weight:${active ? '600' : '400'};cursor:pointer;`;
        return b;
      };
      const profileTab = makeTabBtn('Profile', true);
      const resTab = makeTabBtn('Reservations', false);
      tabBar.appendChild(profileTab);
      tabBar.appendChild(resTab);
      sec.appendChild(tabBar);

      const tabContent = document.createElement('div');
      sec.appendChild(tabContent);

      const setActive = (btn) => {
        [profileTab, resTab].forEach((b) => {
          const active = b === btn;
          b.style.borderBottomColor = active ? '#007bff' : 'transparent';
          b.style.background = active ? '#f8f8f8' : 'transparent';
          b.style.fontWeight = active ? '600' : '400';
        });
      };

      const showProfileTab = () => {
        setActive(profileTab);
        tabContent.innerHTML = '';
        const actionRow = document.createElement('div');
        actionRow.style.cssText = 'display:flex;flex-direction:column;gap:5px;margin-bottom:10px;';
        if (user.loginLink) {
          const a = document.createElement('a');
          a.href = user.loginLink; a.target = '_blank'; a.rel = 'noopener';
          a.textContent = '🔑 Login as User';
          a.style.cssText = 'display:block;background:#007bff;color:#fff;padding:6px 10px;border-radius:4px;text-decoration:none;font-size:12px;text-align:center;';
          actionRow.appendChild(a);
        }
        if (user.profileLink) {
          const a = document.createElement('a');
          a.href = user.profileLink; a.target = '_blank'; a.rel = 'noopener';
          a.textContent = '👤 Open Full Profile';
          a.style.cssText = 'display:block;background:#0056d2;color:#fff;padding:6px 10px;border-radius:4px;text-decoration:none;font-size:12px;text-align:center;';
          actionRow.appendChild(a);
        }
        const syncBtn = document.createElement('button');
        syncBtn.textContent = '⇪ Fix ticket contact';
        syncBtn.title = 'Point this ticket at the TA member\u2019s contact and reply-to address';
        syncBtn.style.cssText = `padding:6px 10px;border:1px solid ${THEME.primary};border-radius:4px;background:#fff;color:${THEME.primary};font-size:12px;cursor:pointer;font-weight:500;`;
        syncBtn.addEventListener('click', (e) =>
          withButtonLoading(e.currentTarget, '⏳', () => syncTicketContact(user, false)));
        actionRow.appendChild(syncBtn);

        const memberNoteBtn = document.createElement('button');
        memberNoteBtn.textContent = '📋 Post Member Note';
        memberNoteBtn.style.cssText = `padding:6px 10px;border:1px solid ${THEME.success};border-radius:4px;background:#fff;color:${THEME.success};font-size:12px;cursor:pointer;font-weight:500;`;
        memberNoteBtn.addEventListener('click', () => onPostMemberNote(memberNoteBtn, user));
        actionRow.appendChild(memberNoteBtn);
        tabContent.appendChild(actionRow);

        const uRows = [
          ['Name', user.fullName || user.name],
          ['Email', user.email],
          ['Phone', user.phone],
          ['Country', user.country],
          ['Preferred Language', user.language],
          ['Status', user.status],
        ].filter(([, val]) => val);
        const uTable = document.createElement('table');
        uTable.style.cssText = 'width:100%;border-collapse:collapse;';
        uRows.forEach(([label, val]) => {
          const tr = document.createElement('tr');
          tr.innerHTML = `<th style="padding:4px 6px;text-align:left;color:#aaa;font-weight:500;font-size:12px;white-space:nowrap;">${escapeHtml(label)}</th><td style="padding:4px 6px;color:${THEME.text};font-size:12px;word-break:break-all;">${escapeHtml(val)}</td>`;
          uTable.appendChild(tr);
        });
        tabContent.appendChild(uTable);
      };

      const renderReservationsList = (reservations) => {
        if (!reservations || !reservations.length) return `<div style="color:${THEME.muted};font-size:12px;">No reservations found.</div>`;
        return reservations.map((r) => {
          const sc = statusColor(r.status);
          return `<div data-bookingid="${escapeHtml(r.bookingId)}" style="padding:6px 8px;border:1px solid ${THEME.border};border-radius:4px;margin-bottom:5px;cursor:pointer;font-size:12px;background:#fff;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span><strong>#${escapeHtml(r.bookingId)}</strong> <span style="color:#666;font-size:11px;">${escapeHtml(r.type || '')}</span></span>
              <span style="color:${sc};font-size:11px;font-weight:600;">${escapeHtml(r.status || '')}</span>
            </div>
            <div style="font-size:11px;color:#666;margin-top:2px;">${escapeHtml(r.guest || '')}${r.checkIn ? ' · ' + escapeHtml(r.checkIn) + ' → ' + escapeHtml(r.checkOut || '') : ''}</div>
          </div>`;
        }).join('');
      };

      const wireReservationRows = () => {
        tabContent.querySelectorAll('[data-bookingid]').forEach((el) => {
          el.onmouseover = () => { el.style.background = '#f5f5f5'; };
          el.onmouseout = () => { el.style.background = '#fff'; };
          el.onclick = async () => {
            const bid = el.dataset.bookingid;
            const ticketId = currentTicketId;
            el.style.opacity = '0.5';
            el.style.background = '#fffbe6';
            const res = await api.booking(bid);
            if (!res.ok || !res.data.success) {
              el.style.opacity = '1';
              el.style.background = '#fff';
              showToast('Booking not found: ' + bid, 'error');
              return;
            }
            ticketBookingCache[ticketId] = res.data.bookingData;
            if (isCurrentTicket(ticketId)) {
              currentBookingId = bid;
              renderBookingPanel();
            }
            recordBookingLink(ticketId, bid, 'manual');
          };
        });
      };

      const showReservationsTab = async () => {
        setActive(resTab);
        if (!user.id) { tabContent.innerHTML = `<div style="color:${THEME.subtle};font-size:12px;">No user ID.</div>`; return; }
        const cached = reservationsCache[String(user.id)];
        if (cached) {
          tabContent.innerHTML = renderReservationsList(cached);
          wireReservationRows();
          return;
        }
        tabContent.innerHTML = `<div style="color:${THEME.subtle};font-size:12px;">⏳ Loading…</div>`;
        const res = await api.userReservations(user.id);
        if (!res.ok) {
          tabContent.innerHTML = `<div style="color:${THEME.danger};font-size:12px;">Failed to load reservations.</div>`;
          return;
        }
        const reservations = res.data.reservations || [];
        reservationsCache[String(user.id)] = reservations;
        tabContent.innerHTML = renderReservationsList(reservations);
        wireReservationRows();
      };

      profileTab.onclick = showProfileTab;
      resTab.onclick = showReservationsTab;
      showProfileTab();
    } else {
      emptyMsg = document.createElement('div');
      emptyMsg.style.cssText = `color:${THEME.subtle};font-size:12px;margin-bottom:8px;`;
      emptyMsg.textContent = 'No member data — search below.';
      sec.appendChild(emptyMsg);
    }

    // Find member — always available, with or without a loaded member.
    const findRow = document.createElement('div');
    findRow.style.cssText = 'display:none;gap:6px;margin-top:6px;';
    const findInput = document.createElement('input');
    findInput.type = 'text';
    findInput.placeholder = 'Email or name…';
    findInput.style.cssText = 'flex:1;min-width:0;padding:6px 9px;border:1px solid #ddd;border-radius:4px;font-size:12px;';
    const findBtn = document.createElement('button');
    findBtn.textContent = '🔍';
    findBtn.style.cssText = `flex:0 0 auto;padding:6px 11px;border:none;border-radius:4px;background:${THEME.primary};color:#fff;font-size:12px;cursor:pointer;`;
    const findResults = document.createElement('div');
    findResults.style.cssText = 'margin-top:6px;font-size:12px;';

    const selectMember = (u, viaAuto, query) => {
      const primary = !u.type || u.type === 'primary';
      const q = (query != null ? query : findInput.value).trim();
      // 'email' only when an automatic lookup matched on an address; a name-based
      // auto-match is the weak case that must not trigger write-back.
      panelUserSource = viaAuto
        ? (/^[^@\s]+@[^@\s]+$/.test(q) ? 'email' : 'name')
        : 'manual';
      panelUserOverride = primary
        ? Object.assign({}, u, { profileLink: `${TA_BASE}/admin/account/viewCustomer/${u.id}` })
        : Object.assign({}, u);
      if (!primary) showToast('Secondary traveler — no Login-as-User available.', 'warning');
      renderBookingPanel();

      // Search results carry no login URL. Pull the member's profile so the
      // genuine token-based link (and the fuller field set) replaces the stub.
      if (primary && u.id) {
        const ticketId = currentTicketId;
        api.user(u.id).then((res) => {
          if (!isCurrentTicket(ticketId)) return;   // maybeSyncMember below writes to the ticket
          if (!res.ok || !res.data || !res.data.user) return;
          if (!panelUserOverride || String(panelUserOverride.id) !== String(u.id)) return;
          const full = res.data.user;
          panelUserOverride = Object.assign({}, panelUserOverride, full, {
            id: panelUserOverride.id,
            profileLink: full.profileLink || panelUserOverride.profileLink,
          });
          renderBookingPanel();
          maybeSyncMember(panelUserOverride);
        }).catch(() => { /* the stub profile link still works */ });
      }
    };

    const doFind = async () => {
      const q = findInput.value.trim();
      if (!q) return;
      await withButtonLoading(findBtn, null, async () => {
        const res = await api.findUser(q);
        findResults.innerHTML = '';
        if (!res.ok) { findResults.textContent = 'Search failed: ' + (res.data.error || ''); return; }
        const results = res.data.results || [];
        if (!results.length) { findResults.textContent = 'No results.'; return; }
        renderResults(results);
      });
    };

    const renderResults = (results) => {
      findResults.innerHTML = '';
      results.slice(0, 5).forEach((u) => {
        const item = document.createElement('div');
        item.style.cssText = 'padding:5px 0;border-bottom:1px solid #f0f0f0;display:flex;align-items:center;justify-content:space-between;gap:8px;';
        const lbl = document.createElement('span');
        lbl.style.cssText = `color:${THEME.text};font-size:12px;`;
        lbl.textContent = `${u.name || ''}${u.email ? ' — ' + u.email : ''}`;
        const pickBtn = document.createElement('button');
        pickBtn.textContent = 'Select';
        pickBtn.style.cssText = `flex:0 0 auto;padding:3px 8px;border:1px solid ${THEME.primary};border-radius:3px;background:#fff;color:${THEME.primary};font-size:11px;cursor:pointer;`;
        pickBtn.onclick = () => selectMember(u, false);
        item.appendChild(lbl);
        item.appendChild(pickBtn);
        findResults.appendChild(item);
      });
    };

    // The fallback lookup off the ticket contact runs without narrating itself:
    // no address in the search box, no "no match for the ticket contact" line —
    // just a spinner, and then either the member, a short list to choose from, or
    // the same empty state the agent would have seen anyway. Which address we
    // guessed is not a fact worth putting on screen.
    const runQuietSearch = async (q) => {
      const ticketId = currentTicketId;
      const box = document.createElement('div');
      box.style.cssText = 'padding:12px 0;text-align:center;';
      box.innerHTML = spinnerHtml(18);
      if (emptyMsg) emptyMsg.style.display = 'none';
      sec.insertBefore(box, findToggle);

      let res = null;
      try { res = await api.findUser(q); } catch (err) { console.warn('[ta] member auto-lookup failed: ' + err.message); }
      box.remove();
      // A match found for the previous ticket's contact must not become this
      // ticket's member — selecting it can repoint this ticket's contact.
      if (!isCurrentTicket(ticketId)) return;
      if (!res || !res.ok) {
        if (res) console.warn('[ta] member auto-lookup failed: ' + ((res.data && res.data.error) || res.status));
        if (emptyMsg) emptyMsg.style.display = '';
        return;
      }
      const results = (res.data && res.data.results) || [];
      if (results.length === 1) { selectMember(results[0], true, q); return; }   // re-renders the card
      if (!results.length) { if (emptyMsg) emptyMsg.style.display = ''; return; }
      renderResults(results);
      const hint = document.createElement('div');
      hint.style.cssText = `color:${THEME.subtle};font-size:11px;margin-bottom:4px;`;
      hint.textContent = 'Possible matches:';
      findResults.insertBefore(hint, findResults.firstChild);
    };
    findBtn.addEventListener('click', () => doFind());
    findInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doFind(); });
    findRow.appendChild(findInput);
    findRow.appendChild(findBtn);

    const findToggle = document.createElement('button');
    findToggle.textContent = '🔍 Find member';
    findToggle.style.cssText = `margin-top:10px;padding:4px 10px;border:1px dashed #aaa;border-radius:4px;background:transparent;color:${THEME.muted};font-size:11px;cursor:pointer;`;
    findToggle.onclick = () => {
      const open = findRow.style.display !== 'none';
      findRow.style.display = open ? 'none' : 'flex';
      if (!open) setTimeout(() => findInput.focus(), 10);
    };
    sec.appendChild(findToggle);
    sec.appendChild(findRow);
    sec.appendChild(findResults);

    container.appendChild(sec);

    // The only seed is the automatic one off the ticket contact; an agent who
    // wants to search types it into the box themselves.
    if (pendingMemberQuery) {
      const q = pendingMemberQuery;
      pendingMemberQuery = null;
      runQuietSearch(q);
    }
  }

  // ===== TICKET ↔ BOOKING LINK =====
  function ticketUrl(ticketId) {
    const m = location.pathname.match(/^\/agent\/([^/]+)\/([^/]+)\//);
    const portal = m ? m[1] : 'mwrlife';
    const dept = m ? m[2] : 'customer-support';
    return `/agent/${portal}/${dept}/tickets/details/${ticketId}`;
  }

  // Recorded as soon as a booking is established for a ticket, so the booking
  // becomes a durable key instead of something re-extracted on every visit.
  // Failure here is non-fatal — the panel still works, we just lose the link.
  async function recordBookingLink(ticketId, bookingId, source) {
    if (!bookingId || !ticketId) return;
    const meta = ticketMetaCache[ticketId] || {};
    try {
      const res = await api.linkTicketBooking({
        ticketId,
        bookingId,
        ticketNumber: meta.ticketNumber || null,
        subject: meta.subject || null,
        status: meta.status || null,
        source: source || 'auto',
      });
      if (!res.ok) console.warn('[ta] link failed:', (res.data && res.data.error) || res.status);
    } catch (err) {
      console.warn('[ta] link failed:', err.message);
    }
    delete duplicateCache[ticketId];
    if (isCurrentTicket(ticketId)) loadDuplicates(true);
  }

  // ===== DUPLICATE SEARCH =====
  // Two sources, deliberately. The ticket_bookings link is exact but only knows
  // tickets an agent has already opened with this overlay running — a freshly
  // arrived duplicate has never been viewed, so it is simply absent from the DB.
  // Zoho's own search covers those, at the cost of being fuzzy. Neither alone is
  // sufficient; the union is.
  const DUP_SEARCH_LIMIT = 20;
  const DUP_ENRICH_MAX = 6;      // DB-only hits we'll spend a ticket fetch on

  function dupHaystack(t) {
    return [t.subject, t.description, t.lastThread && t.lastThread.summary]
      .filter(Boolean).join(' ').toLowerCase();
  }

  // Zoho search matches loosely — a booking ref returns tickets that do not
  // contain it, and a short numeric string returns pure noise. Verification
  // against the ticket's own text is what makes the result trustworthy; it is
  // the same guard the retired freshdeskService.searchTicketsStrict applied.
  async function zdSearchTickets(term, { verify = true, limit = DUP_SEARCH_LIMIT } = {}) {
    if (!term) return [];
    try {
      const res = await zdGet(`/search?searchStr=${encodeURIComponent(term)}&module=tickets&limit=${limit}`);
      let rows = (res && res.data) || [];
      if (verify) {
        const needle = String(term).toLowerCase();
        rows = rows.filter((t) => dupHaystack(t).includes(needle));
      }
      return rows;
    } catch (err) {
      console.warn(`[ta] search "${term}" failed:`, err.message);
      return [];
    }
  }

  // A match carries both WHAT matched and the VALUE it matched on, because the
  // value is what an agent actually needs to see — "booking ID" tells them
  // nothing, "412468" tells them why this ticket surfaced. Mirrors the Freshdesk
  // strip, which showed the matched value rather than the label.
  function normalizeSearchRow(t, label, value) {
    const a = t.assignee;
    return {
      id: String(t.id),
      ticketNumber: t.ticketNumber || null,
      subject: t.subject || '',
      status: t.status || null,
      statusType: t.statusType || null,
      priority: t.priority || null,
      assignee: a ? [a.firstName, a.lastName].filter(Boolean).join(' ') : null,
      createdTime: t.createdTime || null,
      matchedBy: [{ label, value: value == null ? label : String(value) }],
      linked: false,
    };
  }

  function normalizeDbRow(r) {
    return {
      id: String(r.ticket_id),
      ticketNumber: r.ticket_number || null,
      subject: r.subject || '',
      status: r.status || null,
      statusType: null,          // unknown until enriched
      priority: null,
      assignee: null,
      createdTime: r.created_at || null,
      matchedBy: [{ label: 'linked booking', value: String(r.booking_id || '') }],
      linked: true,
    };
  }

  function mergeDuplicates(groups, selfId) {
    const seen = new Map();
    groups.forEach((rows) => {
      rows.forEach((row) => {
        if (String(row.id) === String(selfId)) return;
        const existing = seen.get(row.id);
        if (!existing) { seen.set(row.id, row); return; }
        row.matchedBy.forEach((m) => {
          if (!existing.matchedBy.some((x) => x.label === m.label && x.value === m.value)) {
            existing.matchedBy.push(m);
          }
        });
        existing.linked = existing.linked || row.linked;
        // Search rows carry richer data than DB rows; let them fill the gaps.
        ['ticketNumber', 'subject', 'status', 'statusType', 'priority', 'assignee'].forEach((k) => {
          if (!existing[k] && row[k]) existing[k] = row[k];
        });
      });
    });
    return [...seen.values()];
  }

  // DB-linked tickets that search did not also return have no status, so we
  // cannot honour the open/closed filter for them without a lookup.
  async function enrichLinkedRows(rows) {
    const needy = rows.filter((r) => r.linked && !r.statusType).slice(0, DUP_ENRICH_MAX);
    await Promise.all(needy.map(async (r) => {
      try {
        const t = await zdGet(`/tickets/${r.id}`);
        r.ticketNumber = r.ticketNumber || t.ticketNumber || null;
        r.subject = r.subject || t.subject || '';
        r.status = t.status || r.status;
        r.statusType = t.statusType || null;
        r.priority = r.priority || t.priority || null;
      } catch (e) { /* leave unenriched; it still renders */ }
    }));
    return rows;
  }

  // Every term we can search this ticket on. The contact email comes from the
  // ticket itself, so duplicate detection still works when no booking reference
  // was ever found — which is precisely when an agent is most likely to miss
  // that the ticket is a repeat.
  function collectDuplicateTerms() {
    const bd = ticketBookingCache[currentTicketId];
    const booking = bd && bd.booking;
    const user = getDisplayUser();
    const meta = currentTicketMeta || {};

    const terms = [
      { label: 'booking ID',   value: booking && booking.internalBookingId },
      { label: 'supplier ref', value: booking && booking.supplierId },
      { label: 'member email', value: user && user.email },
      { label: 'contact email', value: meta.email },
    ].filter((t) => t.value);

    // The booking's member and the ticket's contact are usually the same person;
    // searching the same address twice would double-badge every row.
    const seen = new Set();
    return terms.filter((t) => {
      const k = String(t.value).toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  async function loadDuplicates(force) {
    const host = document.getElementById('taDuplicates');
    const ticketId = currentTicketId;
    if (!host || !ticketId) return;
    if (!force && duplicateCache[ticketId]) { renderDuplicates(); return; }

    const terms = collectDuplicateTerms();
    if (!terms.length) {
      host.innerHTML = `<div style="color:${THEME.subtle};font-size:11px;">Nothing to search on yet.</div>`;
      return;
    }

    host.innerHTML = `<div style="color:${THEME.subtle};font-size:11px;">⏳ Searching ${terms.length} reference${terms.length === 1 ? '' : 's'}…</div>`;

    const searches = terms.map((t) =>
      zdSearchTickets(t.value).then((rs) => rs.map((row) => normalizeSearchRow(row, t.label, t.value)))
    );
    const dbLookup = currentBookingId
      ? api.bookingTickets(currentBookingId, ticketId)
          .then((r) => (r.ok ? (r.data.tickets || []).map(normalizeDbRow) : []))
          .catch(() => [])
      : Promise.resolve([]);

    const groups = await Promise.all([dbLookup, ...searches]);
    const merged = await enrichLinkedRows(mergeDuplicates(groups, ticketId));
    duplicateCache[ticketId] = merged;
    if (isCurrentTicket(ticketId)) renderDuplicates();
  }

  async function runManualDuplicateSearch(term) {
    const ticketId = currentTicketId;
    const rows = await zdSearchTickets(term, { verify: false });
    const existing = duplicateCache[ticketId] || [];
    duplicateCache[ticketId] = mergeDuplicates([
      existing,
      rows.map((t) => normalizeSearchRow(t, 'manual search', term)),
    ], ticketId);
    if (isCurrentTicket(ticketId)) renderDuplicates();
  }

  function renderDuplicates() {
    const host = document.getElementById('taDuplicates');
    if (!host) return;
    const all = duplicateCache[currentTicketId] || [];
    // Closed tickets are in Zoho's results by default and statusType cannot be
    // filtered server-side, so the toggle is applied here.
    const rows = dupIncludeClosed ? all : all.filter((r) => r.statusType !== 'Closed');

    const statusChip = (r) => {
      if (!r.status) return '';
      const closed = r.statusType === 'Closed';
      const c = closed ? { bg: '#f1f3f5', fg: '#6c757d' }
              : r.status === 'Open' ? { bg: '#e8f4ff', fg: '#0056d2' }
              : { bg: '#fff3cd', fg: '#856404' };
      return `<span style="background:${c.bg};color:${c.fg};font-size:9px;font-weight:600;padding:1px 6px;border-radius:7px;white-space:nowrap;">${escapeHtml(r.status)}</span>`;
    };

    const priorityChip = (r) => {
      if (!r.priority) return '';
      const c = { Low: { bg: '#f1f3f5', fg: '#6c757d' }, Medium: { bg: '#e8f4ff', fg: '#0056d2' },
                  High: { bg: '#ffe8d6', fg: '#b35200' }, Urgent: { bg: '#fde2e2', fg: '#c82333' } }[r.priority];
      if (!c) return '';
      return `<span title="Priority" style="background:${c.bg};color:${c.fg};font-size:9px;font-weight:600;padding:1px 6px;border-radius:7px;white-space:nowrap;">${escapeHtml(r.priority)}</span>`;
    };

    // Show the matched VALUE, not the label — this is what the Freshdesk strip
    // did, and it is what tells an agent why a ticket surfaced.
    const matchChip = (r) => {
      const values = r.matchedBy.map((m) => m.value).filter(Boolean);
      if (!values.length) return '';
      const title = r.matchedBy.map((m) => `${m.label}: ${m.value}`).join(' · ');
      return `<span title="${escapeHtml(title)}" style="background:#fff3cd;color:#856404;font-size:9px;font-weight:600;padding:2px 6px;border-radius:7px;display:inline-block;margin-top:3px;word-break:break-all;">🔗 ${escapeHtml(values.join(' · '))}</span>`;
    };

    const items = rows.map((r) => {
      const label = r.ticketNumber ? '#' + escapeHtml(r.ticketNumber) : escapeHtml(r.id);
      const subj = r.subject ? escapeHtml(String(r.subject).slice(0, 70)) : '';
      const closed = r.statusType === 'Closed';
      const who = r.assignee ? `<span style="color:${THEME.primary};font-size:9px;font-weight:500;" title="Assigned to">${escapeHtml(r.assignee)}</span>` : '';
      return `<div style="padding:6px 7px;border:1px solid ${THEME.border};border-radius:4px;margin-bottom:5px;color:${THEME.text};background:${closed ? '#fafafa' : '#fff'};">
        <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
          <a href="${ticketUrl(r.id)}" style="font-size:11px;color:#007bff;font-weight:700;text-decoration:none;">${label}</a>
          <button data-tacopy="${escapeHtml(r.id)}" title="Copy link to this ticket" style="flex:0 0 auto;padding:0 4px;height:18px;line-height:1;border:1px solid rgba(128,128,128,0.4);border-radius:3px;background:transparent;color:inherit;font-size:10px;cursor:pointer;">🔗</button>${statusChip(r)}${priorityChip(r)}${who}
        </div>
        <div style="color:#666;font-size:10px;margin:2px 0 0;">${subj}</div>
        <div>${matchChip(r)}</div>
        <div style="display:flex;gap:4px;margin-top:5px;">
          <button data-taact="in" data-taid="${escapeHtml(r.id)}" style="padding:2px 7px;border:1px solid #fd7e14;border-radius:4px;background:#fff;color:#fd7e14;font-size:10px;cursor:pointer;font-weight:600;">View</button>
          <button data-taact="out" data-taid="${escapeHtml(r.id)}" style="padding:2px 7px;border:1px solid #6c757d;border-radius:4px;background:#fff;color:#6c757d;font-size:10px;cursor:pointer;font-weight:600;">📤 Merge out</button>
        </div>
      </div>`;
    }).join('');

    const hiddenCount = all.length - rows.length;
    setCardSummary('taDupPanel', rows.length ? String(rows.length) : '');
    const searched = (collectDuplicateTerms() || []).map((t) => t.label).join(', ');

    host.innerHTML = `
      <div style="font-weight:600;font-size:11px;color:${rows.length ? '#b8860b' : THEME.muted};margin-bottom:6px;">
        ${rows.length ? '⚠ ' + rows.length + ' other ticket' + (rows.length === 1 ? '' : 's') : 'No other open tickets found.'}
      </div>
      ${searched ? `<div style="color:${THEME.subtle};font-size:9px;margin-bottom:7px;">searched: ${escapeHtml(searched)}</div>` : ''}
      <label style="display:flex;align-items:center;gap:5px;color:${THEME.subtle};font-size:10px;margin-bottom:7px;cursor:pointer;">
        <input type="checkbox" id="taDupClosed" ${dupIncludeClosed ? 'checked' : ''} style="margin:0;" />
        incl. closed${hiddenCount > 0 ? ` (${hiddenCount} hidden)` : ''}
      </label>
      ${items}
      <div style="display:flex;gap:5px;margin-top:6px;">
        <input id="taDupQuery" type="text" placeholder="Search tickets…" style="flex:1;min-width:0;padding:5px 8px;border:1px solid #ddd;border-radius:4px;font-size:11px;" />
        <button id="taDupGo" style="flex:0 0 auto;padding:5px 9px;border:1px solid #d3d8de;border-radius:4px;background:#fff;cursor:pointer;font-size:11px;">🔍</button>
      </div>`;

    host.querySelectorAll('[data-tacopy]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const url = location.origin + ticketUrl(btn.dataset.tacopy);
        const ok = await copyText(url);
        if (ok) {
          const prev = btn.textContent;
          btn.textContent = '✓';
          setTimeout(() => { btn.textContent = prev; }, 1200);
        } else {
          showToast('Could not copy — the link is ' + url, 'warning', 6000);
        }
      };
    });

    host.querySelectorAll('[data-taact]').forEach((btn) => {
      btn.onclick = () => {
        const row = (duplicateCache[currentTicketId] || []).find((x) => String(x.id) === btn.dataset.taid);
        if (!row) return;
        if (btn.dataset.taact === 'in') showMergeInModal(row, btn);
        else showMergeOutModal(row, btn);
      };
    });

    document.getElementById('taDupClosed').onchange = (e) => {
      dupIncludeClosed = e.target.checked;
      renderDuplicates();
    };
    const q = document.getElementById('taDupQuery');
    const go = document.getElementById('taDupGo');
    const run = () => {
      const term = q.value.trim();
      if (term) withButtonLoading(go, '⏳', () => runManualDuplicateSearch(term));
    };
    go.onclick = run;
    q.onkeydown = (e) => { if (e.key === 'Enter') run(); };
    layoutRail();
  }

  // ===== WRITE BACK TO ZOHO =====
  // Once the TA member is known, Zoho's own record is often the stale one —
  // shouty imported names, and on migrated tickets a Freshdesk routing address
  // that sends replies nowhere useful.

  // TA stores names in caps ("TATIANA"). Title-case them, respecting the
  // separators that appear in real names.
  function titleCaseName(value) {
    return String(value || '').trim().toLowerCase()
      .replace(/(^|[\s'\u2019\-])([a-z\u00e0-\u00ff])/g, (m, sep, ch) => sep + ch.toUpperCase());
  }

  function splitMemberName(user) {
    let first = user.firstName || null;
    let last = user.lastName || null;
    if (!first && !last) {
      const parts = String(user.fullName || user.name || '').trim().split(/\s+/).filter(Boolean);
      if (parts.length) { first = parts[0]; last = parts.slice(1).join(' ') || null; }
    }
    return { first: first ? titleCaseName(first) : null, last: last ? titleCaseName(last) : null };
  }

  // Only write back when the member was identified on strong evidence. A
  // name-only fallback match is precisely the case that could hand a ticket to
  // the wrong contact and redirect a customer's replies to a stranger.
  function mayAutoSync() {
    return panelUserSource === 'booking' || panelUserSource === 'email' || panelUserSource === 'manual';
  }

  // The ticket's contact is often wrong rather than merely untidy: mail relayed
  // through a shared mailbox attaches every such ticket to one placeholder
  // contact, so replies and history land on the wrong record. Once TA identifies
  // the real member we point the ticket at that person's contact, creating it if
  // Zoho has never seen them.
  async function findOrCreateContact(user, email) {
    const found = await zdGet(`/contacts/search?email=${encodeURIComponent(email)}`);
    const hit = ((found && found.data) || [])[0];
    if (hit && hit.id) return { id: hit.id, created: false, contact: hit };

    // lastName is the only mandatory field on creation.
    const { first, last } = splitMemberName(user);
    const created = await zdPost('/contacts', {
      lastName: last || first || email,
      firstName: first || undefined,
      email,
    });
    if (!created || !created.id) throw new Error('contact creation returned no id');
    return { id: created.id, created: true, contact: created };
  }

  // Names WERE deliberately never written, on the grounds that they are cosmetic
  // and may have been curated by a human. That held while the sync only ever
  // repointed a ticket at an existing contact. It stops holding once the contact
  // carrying the conversation is the one we just inserted: a placeholder record
  // is named after the mailbox it was relayed through, so the agent replying to
  // "member@traveladvantage.com" has no idea who they are writing to.
  //
  // So the name is written, and ONLY onto the contact this sync inserted or
  // linked for this ticket. No other record is touched, and a contact that
  // already carries the member's name is left alone rather than rewritten with
  // an identical value.
  async function syncContactName(contactId, contact, user) {
    const { first, last } = splitMemberName(user);
    if (!first && !last) return null;

    const patch = {};
    const current = contact || {};
    // lastName is mandatory on a contact, so never blank it: fall back the same
    // way creation does.
    const nextLast = last || first;
    if (nextLast && nextLast !== (current.lastName || '')) patch.lastName = nextLast;
    if (last && first && first !== (current.firstName || '')) patch.firstName = first;
    if (!Object.keys(patch).length) return null;

    try {
      await zdPatch(`/contacts/${contactId}`, patch);
      return [first, last].filter(Boolean).join(' ');
    } catch (err) {
      // A name is cosmetic next to the address — never fail the repoint over it.
      console.warn('[ta] contact name update failed:', err.message);
      return null;
    }
  }

  async function syncTicketContact(user, silent) {
    const ticketId = currentTicketId;
    const meta = ticketMetaCache[ticketId] || {};
    const memberEmail = usableEmail(user && user.email);
    if (!memberEmail) {
      if (!silent) showToast('This TA member has no usable email address.', 'warning');
      return [];
    }

    const changed = [];
    try {
      const { id: contactId, created, contact } = await findOrCreateContact(user, memberEmail);
      const staleEmail = String(meta.ticketEmail || '');
      const patch = {};
      if (contactId && String(contactId) !== String(meta.contactId)) patch.contactId = contactId;
      if (memberEmail.toLowerCase() !== staleEmail.toLowerCase()) patch.email = memberEmail;

      // The name goes on whether or not the ticket itself needs repointing — a
      // ticket already aimed at the right contact can still be aimed at a record
      // named after the mailbox the mail was relayed through. A contact we just
      // created already carries the member's name, so it is skipped.
      const renamed = created ? null : await syncContactName(contactId, contact, user);
      if (renamed) changed.push('contact named → ' + renamed);

      if (!Object.keys(patch).length) {
        if (changed.length) showToast('Ticket updated: ' + changed.join(' · '), 'success');
        else if (!silent) showToast('Ticket already points at this member.', 'info');
        return changed;
      }

      await zdPatch(`/tickets/${ticketId}`, patch);

      // Confirm the write rather than trusting a 200. `email` is the address the
      // native reply composer addresses, so a PATCH that silently did not stick
      // would send a customer's reply to the old recipient with nothing on
      // screen to say so. Verified persisting live on 2026-09-16 — this guards a
      // regression, it is not a known fault.
      let live = null;
      try {
        live = await zdGet(`/tickets/${ticketId}`);
      } catch (e) {
        console.warn('[ta] could not verify the ticket write:', e.message);
      }
      if (live && patch.email && String(live.email || '').toLowerCase() !== patch.email.toLowerCase()) {
        console.error('[ta] ticket email PATCH did not persist:', { wanted: patch.email, got: live.email });
        showToast('Zoho did not keep the reply-to address (still ' + (live.email || 'empty')
          + '). Set it by hand before replying.', 'error');
        return changed;
      }

      if (patch.contactId) {
        meta.contactId = patch.contactId;
        changed.push(created ? 'contact created + linked' : 'contact → the member');
      }
      if (patch.email) {
        meta.ticketEmail = patch.email;
        changed.push('reply-to → ' + patch.email);
        // Desk read ticket.email when the page loaded and does not read it again,
        // so a composer opened in this page session still addresses the old
        // recipient. Hand that repair to the composer watcher.
        if (isCurrentTicket(ticketId)) queueRecipientFix(staleEmail, patch.email);
      }

      showToast('Ticket updated: ' + changed.join(' · '), 'success');
      return changed;
    } catch (err) {
      showToast('Could not update the ticket contact: ' + err.message, 'error');
      console.error('[ta] contact reassign failed:', err);
      return changed;
    }
  }

  // Automatic only when the ticket is sitting on a placeholder contact — that is
  // the broken state worth repairing without being asked. Anything else is a
  // judgement call and waits for the button.
  let syncedForTicket = null;
  function maybeSyncMember(user) {
    if (!user || !mayAutoSync()) return;
    if (syncedForTicket === currentTicketId) return;
    const meta = currentTicketMeta || {};
    if (!isPlaceholderEmail(meta.contactEmailRaw)) return;
    syncedForTicket = currentTicketId;
    syncTicketContact(user, true);
  }

  // ===== ACTIONS =====
  // Posted through the agent's own session, so Desk attributes the note to
  // whoever clicked — the reason this is an overlay and not the OAuth widget.
  async function onPostNote(e) {
    const btn = e.currentTarget;
    const ticketId = currentTicketId;
    const bd = ticketBookingCache[ticketId];
    if (!bd || !bd.noteHtml) { showToast('No note to post.', 'error'); return; }
    await withButtonLoading(btn, 'Posting…', async () => {
      try {
        await postComment(ticketId, bd.noteHtml);
        showToast('Note posted.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
        console.error('[ta] post note failed:', err);
      }
    });
  }

  async function onPostMemberNote(btn, user) {
    const v = (val) => escapeHtml(val || '');
    const fields = [
      ['Name', user.fullName || user.name], ['Email', user.email], ['Phone', user.phone],
      ['Instance', user.instance], ['Status', user.status], ['Country', user.country],
      ['Language', user.language],
    ].filter(([, val]) => val);
    const lines = fields.map(([l, val]) => `<div><strong>${l}:</strong> ${v(val)}</div>`).join('');
    const loginLine = user.loginLink ? `<div><strong>Login:</strong> <a href="${user.loginLink}" target="_blank">Login as User</a></div>` : '';
    const profileLine = user.profileLink ? `<div><strong>Profile:</strong> <a href="${user.profileLink}" target="_blank">Open Full Profile</a></div>` : '';
    const noteHtml = `<div style="font-family:system-ui,sans-serif;font-size:13px;line-height:1.8;"><h4 style="margin:0 0 8px;font-size:14px;">👤 Member Details</h4>${lines}${loginLine}${profileLine}</div>`;
    const ticketId = currentTicketId;
    await withButtonLoading(btn, null, async () => {
      try {
        await postComment(ticketId, noteHtml);
        showToast('Member note posted.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  function onViewNote() {
    const bd = ticketBookingCache[currentTicketId];
    if (!bd || !bd.noteHtml) { showToast('No note to show.', 'error'); return; }
    const { body } = createModal('taNoteModal', 'Booking Note', {
      style: 'top:50%;left:50%;transform:translate(-50%,-50%);width:640px;max-height:80vh;',
    });
    body.innerHTML = bd.noteHtml;
  }

  // ===== CHAT TRANSLATION =====
  // Zoho stores an online-chat ticket as a single ONLINE_CHAT thread whose HTML
  // holds the transcript followed by a "Visitor's Info" metadata table (chat
  // duration, brand, waiting time). The metadata is ~90% of the content and must
  // not be translated or posted.
  //
  // Lines already arrive one per speaker / timestamp / message, so translating
  // line by line preserves attribution and ordering for free. Translation is
  // Zia's (ziaTranslate) — an LLM, so line counts are checked per batch below.
  const CHAT_METADATA_MARKER = /^visitor'?s info\b/i;
  const CHAT_CHUNK_CHARS = 4000;   // fewer calls: Zia 429s a burst of ~20

  function isTimestampLine(t) {
    return /^\d{1,2}:\d{2}\s?(am|pm)?$/i.test(t)
      || /^\d{1,2}\s\w{3},?\s+\d{1,2}:\d{2}/i.test(t)
      || /^\d{1,2}\s\w{3}\s\d{4}/i.test(t);
  }

  // Flattens the transcript HTML to ordered logical lines, stopping at the
  // metadata table.
  function extractChatLines(html) {
    const host = document.createElement('div');
    host.innerHTML = html || '';
    const parts = [];
    const walk = (node) => {
      node.childNodes.forEach((n) => {
        if (n.nodeType === 3) {
          const t = n.textContent.replace(/\s+/g, ' ').trim();
          if (t) parts.push(t);
        } else if (n.nodeType === 1) {
          walk(n);
          if (['div', 'tr', 'p', 'br', 'td', 'li'].includes(n.tagName.toLowerCase())) parts.push('\u0000');
        }
      });
    };
    walk(host);

    let lines = parts.join(' ').split('\u0000')
      .map((x) => x.replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    const cut = lines.findIndex((l) => CHAT_METADATA_MARKER.test(l));
    const trimmed = cut !== -1;
    if (trimmed) lines = lines.slice(0, cut);
    return { lines, trimmedMetadata: trimmed };
  }

  // Translates only the lines that carry language. Timestamps pass through
  // untouched — a translator would happily reformat them.
  async function translateChatLines(lines, departmentId) {
    const idx = [];
    lines.forEach((l, i) => { if (!isTimestampLine(l)) idx.push(i); });
    if (!idx.length) return { out: lines.slice(), translated: 0, failed: 0, provider: null };

    const toEnglish = async (text) => {
      try { return await ziaTranslate(text, 'ENGLISH', departmentId); } catch (e) {
        console.warn('[translate] zia failed:', e.message);
        return null;
      }
    };

    const out = lines.slice();
    let batch = [];
    let batchIdx = [];
    let translated = 0;
    let failed = 0;
    const provider = 'zia';

    const flush = async () => {
      if (!batch.length) return;
      const res = await toEnglish(batch.join('\n'));
      const back = res ? res.split('\n') : null;

      // An LLM does not reliably preserve line counts. Only trust a batch whose
      // count survived; otherwise translate one line at a time so a merge can
      // never reattribute text to another speaker.
      if (back && back.length === batch.length) {
        batchIdx.forEach((target, k) => {
          const t = back[k].trim();
          if (t) { out[target] = t; translated++; } else { failed++; }
        });
      } else {
        for (let k = 0; k < batch.length; k++) {
          const one = await toEnglish(batch[k]);
          if (one) {
            out[batchIdx[k]] = one.trim();
            translated++;
          } else {
            failed++;   // leave the original in place, but say so
          }
        }
      }
      batch = [];
      batchIdx = [];
    };

    for (const i of idx) {
      if (batch.join('\n').length + lines[i].length > CHAT_CHUNK_CHARS) await flush();
      batch.push(lines[i]);
      batchIdx.push(i);
    }
    await flush();
    return { out, translated, failed, provider };
  }

  // ===== PER-CONVERSATION TRANSLATE =====
  // Injected next to Desk's own per-message icon button, on every entry in the
  // conversation list — the Zoho counterpart of the Freshdesk script's
  // injectConversationControls.
  //
  // Anchored on the semantic class suffixes, never the build hashes. The action
  // holder Desk uses is -subtablistitemwebcommon-visibleOnHover, so the button is
  // placed as a flex sibling in the -commentlistitemcommon-contentWrapper instead:
  // same position, but visible without hovering.
  const CONV_BLOCK_SEL = '[class*="-conversationlist-listContainer"]';
  const CONV_ICON_SEL  = '[class*="-iconbutton-icon_button_center"]';
  const CONV_BODY_SEL  = '[class*="-richtextcontent-"]';
  const CONV_WRAP_SEL  = '[class*="-commentlistitemcommon-contentWrapper"]';

  // An email entry holds two bodies: the collapsed preview and the full message.
  // Expanding or collapsing it hides one's container and shows the other, so the
  // body — and where a translation goes — is resolved at click time, never when
  // the button was injected. A box attached to the preview vanished the moment
  // Desk expanded the email (it auto-expands the latest one), which read as the
  // button doing nothing.
  const isShown = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  const visibleConvBody = (block) =>
    [...block.querySelectorAll(CONV_BODY_SEL)].find((b) => isShown(b) && (b.innerText || '').trim()) || null;

  // Zia, same-origin — not behind the backend's AI_ENABLED flag.
  function injectConversationTranslate() {
    document.querySelectorAll(CONV_BLOCK_SEL).forEach((block) => {
      if (block.querySelector('.ta-conv-translate')) return;
      const body = block.querySelector(CONV_BODY_SEL);
      if (!body || !(body.innerText || '').trim()) return;

      const icon = block.querySelector(CONV_ICON_SEL);
      const host = (icon && icon.closest(CONV_WRAP_SEL))
        || (icon && icon.closest('button') && icon.closest('button').parentElement);
      if (!host) return;

      const btn = document.createElement('button');
      btn.className = 'ta-conv-translate';
      btn.type = 'button';
      btn.textContent = '🌐';
      btn.title = 'Translate this message to English';
      // visibility:visible because on emails the host is Desk's hover-only "more"
      // wrapper (visibility:hidden until hovered); a visible child still shows.
      btn.style.cssText = 'visibility:visible;flex:0 0 auto;align-self:flex-start;margin-left:6px;width:26px;height:26px;line-height:1;padding:0;'
        + 'border:1px solid rgba(128,128,128,0.45);border-radius:5px;background:transparent;color:inherit;cursor:pointer;font-size:13px;';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleConversationTranslation(block, btn);
      });
      host.appendChild(btn);
    });
  }

  async function toggleConversationTranslation(block, btn) {
    const existing = block.querySelector('.ta-conv-translation');
    // A box whose container Desk has since hidden (the email was expanded or
    // collapsed) is stranded: drop it and translate the body now on screen.
    if (existing && !isShown(existing.parentElement)) existing.remove();
    else if (existing) {
      const hidden = existing.style.display === 'none';
      existing.style.display = hidden ? 'block' : 'none';
      btn.style.background = hidden ? 'rgba(111,66,193,0.18)' : 'transparent';
      return;
    }

    const body = visibleConvBody(block);
    if (!body) { showToast('Nothing to translate in this message.', 'warning'); return; }

    await withButtonLoading(btn, null, async () => {
      // extractChatLines also trims a chat's "Visitor's Info" metadata table; on
      // an ordinary email or note there is no marker and it simply returns the
      // lines.
      const { lines, trimmedMetadata } = extractChatLines(body.innerHTML);
      if (!lines.length) { showToast('Nothing to translate in this message.', 'warning'); return; }

      const result = await translateChatLines(lines, (ticketMetaCache[getZohoTicketId()] || {}).departmentId);
      const translated = result.out;
      if (!result.translated) {
        showToast('Translation failed — showing the original text.', 'error');
      } else if (result.failed) {
        showToast(`${result.failed} of ${result.translated + result.failed} lines could not be translated.`, 'warning');
      }
      const box = document.createElement('div');
      box.className = 'ta-conv-translation';
      // Theme-agnostic on purpose. Zoho ships light and dark themes and this box
      // sits inside their message body, so it inherits their text colour and
      // tints the background translucently rather than hardcoding a palette —
      // a fixed light background inherited white text and became unreadable.
      box.style.cssText = `margin-top:8px;padding:8px 10px;border-left:3px solid ${THEME.primary};`
        + `background:rgba(111,66,193,0.12);border-radius:4px;font-size:13px;line-height:1.55;color:inherit;`;
      box.innerHTML =
        `<div style="font-size:10px;opacity:.65;margin-bottom:5px;text-transform:uppercase;letter-spacing:.04em;">🌐 Translated${result.provider ? ' · ' + escapeHtml(result.provider) : ''}${result.failed ? ` · ${result.failed} line(s) untranslated` : ''}${trimmedMetadata ? ' · visitor-info trimmed' : ''}</div>`
        + translated.map((l, i) => (isTimestampLine(lines[i])
            ? `<div style="opacity:.6;font-size:11px;margin-top:5px;">${escapeHtml(l)}</div>`
            : `<div>${escapeHtml(l)}</div>`)).join('')
        + `<div style="margin-top:7px;"><button class="ta-conv-post" style="padding:3px 9px;border:1px solid ${THEME.success};border-radius:4px;background:transparent;color:${THEME.success};font-size:11px;font-weight:600;cursor:pointer;">📋 Post as note</button></div>`;

      // Desk may have expanded/collapsed the email during the Zia call.
      const target = isShown(body) ? body : (visibleConvBody(block) || body);
      target.insertAdjacentElement('afterend', box);
      btn.style.background = 'rgba(111,66,193,0.18)';
      const boxTicketId = getZohoTicketId();   // the conversation this box sits in

      box.querySelector('.ta-conv-post').addEventListener('click', async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const lineHtml = translated.map((l) => `<div>${escapeHtml(l)}</div>`).join('');
        await withButtonLoading(ev.currentTarget, '⏳', async () => {
          try {
            await postComment(boxTicketId, `<div style="font-family:system-ui,sans-serif;font-size:13px;line-height:1.6;"><h4 style="margin:0 0 8px;">🌐 Translated message</h4>${lineHtml}</div>`);
            showToast('Translation posted as a note.', 'success');
          } catch (err) {
            showToast('Failed to post: ' + err.message, 'error');
          }
        });
      });
    });
  }

  // ===== MERGE =====
  // Freshdesk had no native merge either — /merge-ticket posted a note on the
  // surviving ticket carrying the chosen message, posted a pointer note on the
  // other, and closed it. Reproducing that shape means merge needs no
  // undocumented Zoho endpoint: it is comments plus a status update, both
  // same-origin and both attributed to the acting agent.

  const MSG_FETCH_MAX = 15;   // thread bodies pulled per ticket
  const SUPPLIER_PLACEHOLDER = '[your message here]';

  function fmtDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
      + ' ' + d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }

  // Zoho splits a conversation across two collections: threads (email in/out)
  // and comments (internal notes). Freshdesk returned both in one list, so they
  // are merged chronologically here to give the modals the same shape.
  async function fetchTicketMessages(ticketId) {
    const ticket = await zdGet(`/tickets/${ticketId}`);
    const [threadList, commentList] = await Promise.all([
      zdGet(`/tickets/${ticketId}/threads?limit=20`).then((r) => (r && r.data) || []).catch(() => []),
      zdGet(`/tickets/${ticketId}/comments?limit=20`).then((r) => (r && r.data) || []).catch(() => []),
    ]);

    // The list carries only a truncated summary; real bodies need the detail call.
    const details = await Promise.all(
      threadList.slice(0, MSG_FETCH_MAX).map((t) =>
        zdGet(`/tickets/${ticketId}/threads/${t.id}`).catch(() => null)
      )
    );

    const messages = [];
    details.forEach((d, i) => {
      const t = d || threadList[i];
      if (!t) return;
      const incoming = t.direction === 'in';
      const author = (t.author && (t.author.name || t.author.email)) || t.fromEmailAddress || null;
      messages.push({
        label: incoming ? '📩 Customer' : '📤 Agent reply',
        bg: incoming ? '#f8f9fa' : '#f0f4ff',
        border: incoming ? '#6c757d' : '#0056d2',
        html: d ? (d.content || d.summary || '') : (t.summary || ''),
        author,
        date: t.createdTime,
      });
    });
    commentList.forEach((c) => {
      messages.push({
        label: c.isPublic ? '💬 Public comment' : '📌 Agent note',
        bg: '#fffbf0',
        border: '#fd7e14',
        html: c.content || '',
        author: (c.commenter && (c.commenter.name || c.commenter.email)) || null,
        date: c.commentedTime || c.createdTime,
      });
    });

    messages.sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));
    return { ticket, messages };
  }

  // Posts the carried message onto the survivor, leaves a pointer on the other,
  // then closes it. The close is last and reported separately: if it fails the
  // content has still been preserved, which is the part that cannot be redone.
  async function mergeTickets({ sourceId, sourceNumber, targetId, targetNumber, html }) {
    const sourceLink = location.origin + ticketUrl(sourceId);
    const targetLink = location.origin + ticketUrl(targetId);

    await postComment(targetId, `<p>Merged from <a href="${sourceLink}">#${sourceNumber || sourceId}</a></p>${html}`);

    try {
      await postComment(sourceId, `<p>Merged into <a href="${targetLink}">#${targetNumber || targetId}</a></p>`);
    } catch (err) {
      console.warn('[ta] pointer note on source failed:', err.message);
    }

    await zdPatch(`/tickets/${sourceId}`, { status: 'Closed' });
  }

  function buildMessageList(container, messages, actionLabel, onPick) {
    if (!messages.length) {
      container.innerHTML = `<span style="color:${THEME.subtle};">(no content)</span>`;
      return;
    }
    messages.forEach((m) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = `margin-bottom:10px;padding:8px 10px;background:${m.bg};border-left:3px solid ${m.border};border-radius:3px;font-size:12px;line-height:1.5;`;
      const head = document.createElement('div');
      head.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;margin-bottom:4px;gap:6px;flex-wrap:wrap;';
      const meta = document.createElement('div');
      meta.innerHTML = `<span style="font-size:10px;color:#999;font-weight:600;">${escapeHtml(m.label)}</span>`
        + ((m.author || m.date)
          ? `<div style="font-size:10px;color:#aaa;margin-top:1px;">${escapeHtml([m.author, fmtDate(m.date)].filter(Boolean).join(' · '))}</div>`
          : '');
      const btn = document.createElement('button');
      btn.textContent = actionLabel;
      btn.style.cssText = 'padding:2px 8px;border:1px solid #fd7e14;border-radius:4px;background:#fff;color:#fd7e14;font-size:10px;cursor:pointer;font-weight:600;flex-shrink:0;';
      btn.onclick = (e) => { e.stopPropagation(); onPick(m.html, btn); };
      head.appendChild(meta);
      head.appendChild(btn);
      const content = document.createElement('div');
      content.innerHTML = m.html;
      wrap.appendChild(head);
      wrap.appendChild(content);
      container.appendChild(wrap);
    });
  }

  // Merge IN: read the duplicate's messages, pick one, bring it into this ticket
  // and close the duplicate.
  async function showMergeInModal(dup, triggerBtn) {
    // The modal outlives navigation, so "this ticket" is fixed when it opens.
    const ticketId = currentTicketId;
    const mineNumber = (ticketMetaCache[ticketId] || {}).ticketNumber || null;
    let data;
    try {
      data = await withButtonLoading(triggerBtn, '⏳', () => fetchTicketMessages(dup.id));
    } catch (err) {
      showToast('Could not load ticket: ' + err.message, 'error');
      return;
    }
    const num = dup.ticketNumber || dup.id;
    const { body } = createModal('taMergeIn', `#${num} — ${data.ticket.subject || ''}`, {
      style: 'top:8%;left:50%;transform:translateX(-50%);width:680px;max-width:92vw;height:78vh;',
      zIndex: 1000001,
    });
    const hint = document.createElement('div');
    hint.style.cssText = `font-size:11px;color:${THEME.subtle};margin-bottom:10px;`;
    hint.textContent = `Pick a message to merge into #${mineNumber || ticketId} — #${num} will be closed.`;
    body.appendChild(hint);
    const list = document.createElement('div');
    body.appendChild(list);

    buildMessageList(list, data.messages, '📥 Merge in', async (html, btn) => {
      if (!window.confirm(`Bring this message into #${mineNumber || ticketId} and close #${num}?`)) return;
      await withButtonLoading(btn, '⏳ Merging…', async () => {
        try {
          await mergeTickets({
            sourceId: dup.id,
            sourceNumber: dup.ticketNumber,
            targetId: ticketId,
            targetNumber: mineNumber,
            html,
          });
          document.getElementById('taMergeIn').remove();
          showToast(`Merged from #${num} — it has been closed.`, 'success');
          delete duplicateCache[ticketId];
          if (isCurrentTicket(ticketId)) loadDuplicates(true);
        } catch (err) {
          showToast('Merge failed: ' + err.message, 'error');
        }
      });
    });
  }

  // Merge OUT: pick a message from THIS ticket, push it to the duplicate, and
  // close this one. The chosen text is editable before sending.
  async function showMergeOutModal(dup, triggerBtn) {
    const ticketId = currentTicketId;   // pinned: the modal outlives navigation
    let data;
    try {
      data = await withButtonLoading(triggerBtn, '⏳', () => fetchTicketMessages(ticketId));
    } catch (err) {
      showToast('Could not load this ticket: ' + err.message, 'error');
      return;
    }
    const num = dup.ticketNumber || dup.id;
    const mine = (ticketMetaCache[ticketId] || {}).ticketNumber || ticketId;
    const { body } = createModal('taMergeOut', `Merge #${mine} → #${num}`, {
      style: 'top:50%;left:50%;transform:translate(-50%,-50%);width:680px;max-width:92vw;max-height:84vh;',
      zIndex: 1000001,
    });

    const hint = document.createElement('div');
    hint.style.cssText = `font-size:11px;color:${THEME.subtle};margin-bottom:10px;`;
    hint.textContent = 'Select a message, edit if needed, then confirm.';
    body.appendChild(hint);
    const list = document.createElement('div');
    body.appendChild(list);

    const editorWrap = document.createElement('div');
    editorWrap.style.cssText = 'position:sticky;bottom:0;background:#fffbf0;border-top:2px solid #fd7e14;margin:10px -16px -16px;padding:10px 16px;';
    editorWrap.innerHTML = `<div style="font-size:11px;color:${THEME.muted};margin-bottom:4px;font-weight:600;">Note to post on #${escapeHtml(String(num))}:</div>`;
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    editor.style.cssText = 'min-height:60px;max-height:150px;overflow-y:auto;border:1px solid #ddd;border-radius:4px;padding:6px 8px;font-size:12px;background:#fff;outline:none;';
    editor.innerHTML = `<span style="color:#aaa;font-style:italic;">Select a message above…</span>`;
    let picked = false;
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;justify-content:flex-end;margin-top:6px;';
    const confirmBtn = document.createElement('button');
    confirmBtn.textContent = `📤 Merge out → #${num}`;
    confirmBtn.style.cssText = 'padding:5px 12px;border:none;border-radius:4px;background:#6c757d;color:#fff;font-size:11px;cursor:pointer;font-weight:600;';
    actions.appendChild(confirmBtn);
    editorWrap.appendChild(editor);
    editorWrap.appendChild(actions);
    body.appendChild(editorWrap);

    buildMessageList(list, data.messages, '✏️ Use this', (html) => {
      editor.innerHTML = html;
      picked = true;
      editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });

    confirmBtn.onclick = async () => {
      if (!picked) { showToast('Select a message first.', 'error'); return; }
      if (!window.confirm(`Merge #${mine} into #${num}? This posts a note on #${num} and closes #${mine}.`)) return;
      await withButtonLoading(confirmBtn, '⏳ Merging…', async () => {
        try {
          await mergeTickets({
            sourceId: ticketId,
            sourceNumber: (ticketMetaCache[ticketId] || {}).ticketNumber || null,
            targetId: dup.id,
            targetNumber: dup.ticketNumber,
            html: editor.innerHTML,
          });
          document.getElementById('taMergeOut').remove();
          showToast(`Merged #${mine} into #${num} — this ticket is closed.`, 'success');
          delete duplicateCache[ticketId];
          if (isCurrentTicket(ticketId)) loadDuplicates(true);
        } catch (err) {
          showToast('Merge failed: ' + err.message, 'error');
        }
      });
    };
  }

  // ===== SUPPLIER (HOTEL) EMAIL =====
  // Entirely client-side: the recipient comes from bookingData.supplier (the
  // backend's SUPPLIER_MAP, already on the booking payload) and the body is
  // built here. The agent confirms/edits, then the send goes through Desk's own
  // sendReply from their session, so the mail is attributed to them.

  function getAgentName() {
    return GM_getValue('ta_agent_name', '');
  }

  // The email signs itself with a name. Desk exposes no reliable "current agent"
  // endpoint (/agents/me is a 404), so the agent states their name once and it is
  // stored locally. Without this every agent would sign as whoever the builder's
  // default names.
  function promptForAgentName(force) {
    const existing = getAgentName();
    if (existing && !force) return existing;
    const entered = window.prompt(
      'Your name for outgoing supplier emails\n\n' +
      'Used in the greeting and signature, e.g. "Maria S."',
      existing || ''
    );
    if (entered && entered.trim()) {
      GM_setValue('ta_agent_name', entered.trim());
      return entered.trim();
    }
    return existing;
  }

  // sendReply requires a fromEmailAddress, and Zoho only accepts an address that
  // is configured, active AND verified for the ticket's department. An earlier
  // version read it off the ticket's threads and fell back to "any thread with a
  // from address" — on a ticket whose only thread is inbound that resolved to the
  // CUSTOMER's address, which Zoho rejected as INVALID_DATA. It would have been
  // worse if it had succeeded.
  // Departments with no mailbox of their own (Travel Support returns an empty
  // list) send from Customer Support's address instead.
  const FALLBACK_FROM = { address: 'support@mwrlife.com', displayName: 'MWR Life Support', isDefault: true };

  async function fetchFromAddresses(departmentId) {
    if (!departmentId) return [];
    if (fromAddressCache[departmentId]) return fromAddressCache[departmentId];
    const res = await zdGet(`/mailReplyAddress?departmentId=${encodeURIComponent(departmentId)}`);
    const rows = ((res && res.data) || [])
      .filter((r) => r.isActive && r.isVerified && r.address)
      .map((r) => ({
        address: r.address,
        displayName: r.displayName || '',
        isDefault: !!r.isDepartmentDefault,
      }));
    if (!rows.length) rows.push(FALLBACK_FROM);
    fromAddressCache[departmentId] = rows;
    return rows;
  }

  // Preference order: whatever this ticket has already replied from, then the
  // department default, then the first active+verified address.
  async function pickFromAddress(ticketId, departmentId) {
    const options = await fetchFromAddresses(departmentId);
    if (!options.length) return { options: [], chosen: null };

    let priorAddress = null;
    try {
      const threads = await zdGet(`/tickets/${ticketId}/threads?limit=10`);
      const out = ((threads && threads.data) || []).filter((t) => t.direction === 'out' && t.fromEmailAddress);
      if (out.length) priorAddress = String(out[0].fromEmailAddress);
    } catch (e) { /* optional signal */ }

    const matchesPrior = priorAddress
      ? options.find((o) => priorAddress.indexOf(o.address) !== -1)
      : null;
    const chosen = matchesPrior || options.find((o) => o.isDefault) || options[0];
    return { options, chosen };
  }

  // Body structure is a port of the Freshdesk composer's supplier template
  // (buildReplySignature with recipientType 'supplier'): greeting addressed to
  // the supplier team, opener, a reference block identifying the booking, then
  // a placeholder for the agent's actual message, then the support signature.
  function buildSupplierEmailHtml(booking, details, user, agentName) {
    const stripHtml = (x) => (x ? String(x).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '');
    const supplierName = booking && booking.supplierName
      ? stripHtml(booking.supplierName).replace(/\s*\(\d+\)\s*$/, '')
      : 'team';
    const hotelDisplay = (details && details.hotelName) || (booking && stripHtml(booking.supplierName)) || null;

    const ref = [
      booking && booking.supplierId ? 'This is in reference to ' + escapeHtml(booking.supplierId) : null,
      hotelDisplay ? escapeHtml(hotelDisplay) : null,
      booking && booking.guestName ? escapeHtml(booking.guestName) : null,
      (booking && booking.checkIn && booking.checkOut) ? escapeHtml(booking.checkIn + ' — ' + booking.checkOut) : null,
      booking && booking.mwrRoomType ? escapeHtml(booking.mwrRoomType) : null,
    ].filter(Boolean).join('<br>');

    // Fixed block — the only variable in it is who is signing. Numbers and
    // addresses are the ones support actually publishes; do not regenerate them
    // from anything TA returns.
    const sig = [
      'Sincerely,',
      escapeHtml(agentName || 'Travel Advantage Support'),
      'Travel Advantage Support',
      '--------------------------------',
      '',
      'USA: +1 877 651 4562',
      'France: +33 1 85 14 94 04',
      'Belgium: +32 71 96 22 65',
      'Portugal: +351 21 060 9677',
      '',
      'member@traveladvantage.com',
      '<a href="https://www.traveladvantage.com/">www.traveladvantage.com</a>',
      '—',
    ].join('<br>');

    return `<p>Hello dear ${escapeHtml(supplierName)} team,</p>`
      + `<p>I hope this email finds you well.</p>`
      + (ref ? `<p>${ref}</p>` : '')
      + `<p>${SUPPLIER_PLACEHOLDER}</p>`
      + `<p>${sig}</p>`;
  }

  async function openSupplierEmail() {
    const ticketId = currentTicketId;
    const bd = ticketBookingCache[ticketId];
    if (!bd || !bd.booking) { showToast('No booking loaded.', 'error'); return; }
    const agentName = promptForAgentName(false);
    if (!agentName) { showToast('A sender name is needed to send supplier email.', 'warning'); return; }
    let from = { options: [], chosen: null };
    try {
      from = await pickFromAddress(ticketId, (ticketMetaCache[ticketId] || {}).departmentId);
    } catch (err) {
      console.warn('[ta] from-address lookup failed:', err.message);
    }
    if (!from.options.length) {
      showToast('No active, verified sender address for this department — cannot send.', 'error');
      return;
    }
    if (!isCurrentTicket(ticketId)) return;   // moved on while the From list loaded
    showSupplierEmailModal(bd, agentName, from, ticketId);
  }

  function onSupplierEmail(e) {
    return withButtonLoading(e.currentTarget, '⏳', openSupplierEmail);
  }

  // ticketId is the ticket the modal was opened on; Send goes there even if the
  // agent has navigated since, because the body is that ticket's booking.
  function showSupplierEmailModal(bd, agentName, from, ticketId) {
    const { booking, details, user, supplier } = bd;
    const stripHtml = (x) => (x ? String(x).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '');
    const supplierName = stripHtml(booking.supplierName).replace(/\s*\(\d+\)\s*$/, '');
    const to = (supplier && supplier.email) || '';
    const contactUrl = supplier && supplier.contactUrl;
    const note = supplier && supplier.note;

    const { body } = createModal('taSupplierEmail', `✉ Email supplier — ${supplierName}`, {
      style: 'top:50%;left:50%;transform:translate(-50%,-50%);width:720px;max-width:94vw;max-height:86vh;',
    });

    // Several suppliers carry hard requirements here — mandatory CC addresses,
    // exact subject formats, separate emergency/post-travel inboxes. Showing it
    // as a prominent banner rather than a footnote is deliberate.
    const noteBanner = note
      ? `<div style="background:#fff3cd;border:1px solid #ffe08a;border-radius:5px;padding:8px 10px;font-size:12px;color:#856404;margin-bottom:10px;line-height:1.5;"><strong>⚠ ${escapeHtml(supplierName)}:</strong> ${escapeHtml(note)}</div>`
      : '';
    const urlLine = contactUrl
      ? `<div style="font-size:12px;color:${THEME.muted};margin-bottom:10px;">No email on file — contact via <a href="${escapeHtml(contactUrl)}" target="_blank" rel="noopener">${escapeHtml(contactUrl)}</a></div>`
      : '';
    const unknown = !supplier
      ? `<div style="background:#f8d7da;border:1px solid #f5c2c7;border-radius:5px;padding:8px 10px;font-size:12px;color:#721c24;margin-bottom:10px;">No entry in the supplier list for "<strong>${escapeHtml(supplierName)}</strong>". Enter the address manually.</div>`
      : '';

    body.innerHTML = `
      ${unknown}${noteBanner}${urlLine}
      <label style="display:block;font-size:11px;color:${THEME.muted};margin-bottom:3px;">From</label>
      <select id="taSupFrom" style="width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid #d3d8de;border-radius:4px;font-size:13px;margin-bottom:10px;background:#fff;">
        ${from.options.map((o) => `<option value="${escapeHtml(o.address)}" ${o === from.chosen ? 'selected' : ''}>${escapeHtml(o.displayName)} &lt;${escapeHtml(o.address)}&gt;</option>`).join('')}
      </select>
      <label style="display:block;font-size:11px;color:${THEME.muted};margin-bottom:3px;">To</label>
      <input id="taSupTo" type="text" value="${escapeHtml(to)}" placeholder="supplier@example.com"
        style="width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid ${to ? '#d3d8de' : THEME.danger};border-radius:4px;font-size:13px;margin-bottom:10px;" />
      <label style="display:block;font-size:11px;color:${THEME.muted};margin-bottom:3px;">
        Body — signing as ${escapeHtml(agentName)}
        <button id="taSupRename" style="background:none;border:none;color:${THEME.primary};font-size:11px;cursor:pointer;text-decoration:underline;">change</button>
      </label>
      <div id="taSupBody" contenteditable="true"
        style="border:1px solid #d3d8de;border-radius:4px;padding:10px;max-height:34vh;overflow-y:auto;font-size:13px;line-height:1.5;background:#fff;"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
        <button id="taSupCancel" style="padding:8px 14px;border:1px solid #d3d8de;border-radius:5px;background:#fff;cursor:pointer;font-size:13px;">Cancel</button>
        <button id="taSupSend" style="padding:8px 18px;border:none;border-radius:5px;background:${THEME.success};color:#fff;font-weight:600;cursor:pointer;font-size:13px;">Send</button>
      </div>`;

    document.getElementById('taSupBody').innerHTML = buildSupplierEmailHtml(booking, details, user, agentName);

    document.getElementById('taSupCancel').onclick = () => document.getElementById('taSupplierEmail').remove();
    document.getElementById('taSupRename').onclick = (ev) => {
      ev.preventDefault();
      const name = promptForAgentName(true);
      if (name) {
        document.getElementById('taSupplierEmail').remove();
        showSupplierEmailModal(bd, name, from, ticketId);
      }
    };

    const sendBtn = document.getElementById('taSupSend');
    sendBtn.onclick = async () => {
      const to = document.getElementById('taSupTo').value.trim();
      const content = document.getElementById('taSupBody').innerHTML;
      if (!to) { showToast('Enter a recipient address.', 'error'); return; }
      if (content.includes(SUPPLIER_PLACEHOLDER)) {
        showToast('Replace the "[your message here]" placeholder first.', 'error');
        return;
      }
      if (!window.confirm(`Send this email to ${to}?`)) return;

      await withButtonLoading(sendBtn, 'Sending…', async () => {
        try {
          const fromEmailAddress = document.getElementById('taSupFrom').value;
          if (!fromEmailAddress) {
            showToast('Pick a From address.', 'error');
            return;
          }
          const payload = {
            content,
            contentType: 'html',
            channel: 'EMAIL',
            fromEmailAddress,
            to,
          };
          await zdPost(`/tickets/${ticketId}/sendReply`, payload);
          showToast('Supplier email sent.', 'success');
          document.getElementById('taSupplierEmail').remove();
        } catch (err) {
          showToast('Send failed: ' + err.message, 'error');
          console.error('[ta] supplier email send failed:', err);
        }
      });
    };
  }

  // ===== LOAD =====
  let loadInFlight = null;

  async function loadTicket(ticketId) {
    // A load costs a ticket read, a Groq extraction, a booking lookup and four
    // duplicate searches. Never allow two to overlap, so a repair bug can cost at
    // most one redundant pass rather than an unbounded pile-up.
    if (loadInFlight === ticketId) return;
    loadInFlight = ticketId;
    try {
      await loadTicketInner(ticketId);
    } finally {
      if (loadInFlight === ticketId) loadInFlight = null;
    }
  }

  async function loadTicketInner(ticketId) {
    currentTicketId = ticketId;
    panelUserOverride = null;
    currentTicketMeta = null;
    currentBookingId = null;
    panelNotice = null;
    pendingMemberQuery = null;
    currentChatThreadId = null;
    panelUserSource = null;
    syncedForTicket = null;
    pendingRecipientFix = null;
    injectPanels();

    const cached = ticketBookingCache[ticketId];
    const haveBooking = cached !== undefined;   // null means "looked, found none"
    if (haveBooking) {
      currentBookingId = cached && cached.booking ? cached.booking.internalBookingId : null;
      renderBookingPanel();
    } else {
      renderPanelLoading();
    }

    // The ticket read serves both halves, so it happens before either. It needs
    // no backend key — it is a same-origin Desk call.
    let ctx = null;
    try {
      ctx = await fetchTicketContext(ticketId);
      const meta = {
        ticketNumber: ctx.ticket.ticketNumber || null,
        subject: ctx.ticket.subject || null,
        status: ctx.ticket.status || null,
        email: ctx.email || null,             // contact's real address, not the channel's
        contactName: ctx.contactName || null,
        contactId: ctx.ticket.contactId || null,
        contactEmailRaw: ctx.contactEmailRaw || null,
        contactFirstName: ctx.contactFirstName || null,
        contactLastName: ctx.contactLastName || null,
        ticketEmail: ctx.ticket.email || null,
        departmentId: ctx.ticket.departmentId || null,
        priority: ctx.ticket.priority || null,
        teamId: ctx.ticket.teamId || null,
        assigneeId: ctx.ticket.assigneeId || null,
      };
      ticketMetaCache[ticketId] = meta;
      ensureTicketType(ticketId, ctx.ticket.cf && ctx.ticket.cf.cf_ticket_type);
      if (!isCurrentTicket(ticketId)) return;
      currentTicketMeta = meta;
      currentChatThreadId = ctx.chatThreadId;
      renderTicketPanel();   // the header shows the ticket number
    } catch (err) {
      console.error('[ta] ticket read failed:', err);
      if (!isCurrentTicket(ticketId)) return;
      if (!haveBooking) {
        noteFailure('Could not read the ticket: ' + err.message);
        ticketBookingCache[ticketId] = null;
        renderBookingPanel();
      }
    }


    // Duplicates run on EVERY ticket, whether or not a booking is ever found and
    // whether or not a backend key is set: the search half is same-origin, and a
    // ticket with no booking reference is exactly where a repeat goes unnoticed.
    loadDuplicates(true);

    // Known from cache to have no booking: still identify the member from the
    // ticket contact, since the panel was rendered before the ticket was read.
    if (ctx && ticketBookingCache[ticketId] === null) {
      if (seedMemberLookupFromTicket()) renderBookingPanel();
    }

    if (haveBooking || !ctx) return;

    if (!getSecret()) {
      renderPanelMessage(`<div style="color:${THEME.subtle};font-size:13px;">No backend key set. Click ⚙ above to enter it.</div>`);
      return;
    }

    try {
      let bookingId = null;

      if (AI_ENABLED) {
        renderPanelLoading();
        const ext = await api.extract({ subject: ctx.subject, description: ctx.description });
        if (!isCurrentTicket(ticketId)) return;
        if (!ext.ok) {
          ticketBookingCache[ticketId] = null;
          noteFailure('Could not read a booking reference: ' + ((ext.data && ext.data.error) || 'extraction failed'));
          seedMemberLookupFromTicket();
          renderBookingPanel();
          return;
        }
        bookingId = ext.data.bookingId;
      } else {
        // Extraction is deprecated. A ticket already linked to a booking still
        // resolves instantly; anything else waits for the agent to pick one via
        // Change Booking, which writes the link for next time.
        renderPanelLoading();
        const linked = await api.ticketBooking(ticketId);
        if (!isCurrentTicket(ticketId)) return;
        if (linked.ok && linked.data && linked.data.link) bookingId = linked.data.link.booking_id;
      }

      if (!bookingId) {
        ticketBookingCache[ticketId] = null;
        currentBookingId = null;
        seedMemberLookupFromTicket();
        renderBookingPanel();
        return;
      }

      renderPanelLoading();
      const res = await api.booking(bookingId);
      if (!isCurrentTicket(ticketId)) return;
      if (!res.ok || !res.data.success) {
        // A reference resolved but TA has no such booking — a common, recoverable
        // state (typo, supplier ref, cancelled record, or a stale link row).
        ticketBookingCache[ticketId] = null;
        noteFailure(`Reference "${bookingId}" ${AI_ENABLED ? 'was found in the ticket' : 'is linked to this ticket'} but no matching booking exists in TA.`, bookingId);
        seedMemberLookupFromTicket();
        renderBookingPanel();
        return;
      }
      currentBookingId = bookingId;
      ticketBookingCache[ticketId] = res.data.bookingData;
      panelUserSource = 'booking';
      renderBookingPanel();
      // Re-runs the duplicate search now that booking ID and supplier ref are
      // available as additional terms.
      recordBookingLink(ticketId, bookingId, 'auto');
      const bookingUser = res.data.bookingData && res.data.bookingData.user;
      if (bookingUser) maybeSyncMember(bookingUser);
    } catch (err) {
      console.error('[ta] load failed:', err);
      if (!isCurrentTicket(ticketId)) return;
      ticketBookingCache[ticketId] = null;
      noteFailure('Booking lookup failed: ' + err.message);
      seedMemberLookupFromTicket();
      renderBookingPanel();
    }
  }

  // ===== DESK'S NATIVE REPLY COMPOSER =====
  // Desk's own reply editor, not ours. Two things about it are measured, not
  // assumed (live on 2026-09-16, recorded in tasks/zoho-endpoints.md):
  //
  //   - Its To address comes from `ticket.email`, read once when the page loaded.
  //     Not the contact record, not the thread — proven on a migrated ticket
  //     where all three disagreed. So a composer opened after syncTicketContact
  //     repoints the ticket still addresses the OLD recipient. The PATCH itself
  //     is fine and verified to persist; Desk simply never re-reads it.
  //   - The quoted history is pasted into the body, and agents delete it by hand
  //     on every reply.
  //
  // Both are repaired here rather than at the record, because the record is
  // already right. DOM anchors are semantic suffixes, never build hashes:
  //   -composebox-composeRow   one recipient row
  //   -emailtag-item           one recipient chip, holding
  //     -tag-text              its address, and
  //     -tag-close             a real BUTTON that removes it
  //   -tokenlist-placeholder   the row's address input
  //   iframe.KB_Editor_iframe  the reply body, same-origin and editable
  const SEL_COMPOSE_ROW = '[class*="-composebox-composeRow"]';
  const SEL_EMAIL_CHIP  = '[class*="-emailtag-item"]';
  const SEL_CHIP_TEXT   = '[class*="-tag-text"]';
  const SEL_CHIP_CLOSE  = 'button[class*="-tag-close"]';
  const SEL_TOKEN_INPUT = 'input[class*="-tokenlist-placeholder"]';
  const SEL_EDITOR      = 'iframe.KB_Editor_iframe';

  // `---- on <date> <sender> wrote ----`, the divider Desk puts above the quote.
  //
  // Deliberately NOT a bare run of dashes. A real reply body carries three of
  // them: this divider, the agent signature's own 32-dash rule, and the quoted
  // copy's. Measured on #587984 at lines 20, 5 and 80 respectively — so the
  // loose rule would cut at line 5 and take the signature's phone list and
  // member@traveladvantage.com with it.
  const QUOTE_DIVIDER = /^\s*-{3,}\s*on\b.*\bwrote\s*-{3,}\s*$/i;

  // Set by syncTicketContact when it changes ticket.email: { from, to }.
  // Cleared once applied, or when the ticket changes.
  let pendingRecipientFix = null;

  function queueRecipientFix(from, to) {
    if (!from || !to || from.toLowerCase() === to.toLowerCase()) return;
    pendingRecipientFix = { from, to };
  }

  function chipAddress(chip) {
    const el = chip.querySelector(SEL_CHIP_TEXT);
    const raw = (el ? el.textContent : chip.textContent) || '';
    const m = raw.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/);
    return m ? m[0] : raw.trim();
  }

  // React owns these chips, so the address is added through the row's own input
  // and removed with the row's own close button. Writing chip text directly
  // would change what the agent SEES without changing what Desk SENDS — strictly
  // worse than the stale address it was meant to fix.
  function addRecipient(row, address) {
    let input = row.querySelector(SEL_TOKEN_INPUT);
    if (!input) {
      // The input only materialises once the row is focused. A bare .click() is
      // not enough; Desk wants the full mouse sequence.
      const target = row.querySelector('[class*="-tokenlist-"]') || row;
      ['mousedown', 'mouseup', 'click'].forEach((type) =>
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window })));
      input = row.querySelector(SEL_TOKEN_INPUT);
    }
    if (!input) return false;

    // React tracks the previous value on the node, so assigning .value directly
    // is swallowed as a no-op. Go through the prototype setter.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    input.focus();
    setter.call(input, address);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    ['keydown', 'keypress', 'keyup'].forEach((type) =>
      input.dispatchEvent(new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true,
      })));
    return true;
  }

  function chipsIn(row) {
    return [...row.querySelectorAll(SEL_EMAIL_CHIP)];
  }

  function hasAddress(row, address) {
    return chipsIn(row).some((c) => chipAddress(c).toLowerCase() === address.toLowerCase());
  }

  // Add the new address FIRST and confirm the chip actually rendered, only then
  // remove the stale one. The order matters: React renders the chip a tick after
  // the Enter, so removing first — or removing on the strength of the add call
  // alone — risks a composer addressed to nobody, which is a worse failure than
  // the stale address this exists to fix. If the add cannot be confirmed the old
  // chip stays and the agent is told.
  let recipientFixInFlight = false;

  async function repairComposerRecipients() {
    const fix = pendingRecipientFix;
    if (!fix || recipientFixInFlight) return;

    // Only ever touch a chip holding the exact address we just replaced. That is
    // what keeps this off the From row and off any Cc the agent added by hand —
    // From carries a configured MWR address, never the customer's.
    const row = [...document.querySelectorAll(SEL_COMPOSE_ROW)].find((r) => hasAddress(r, fix.from));
    if (!row) return;

    recipientFixInFlight = true;
    try {
      if (!hasAddress(row, fix.to)) {
        addRecipient(row, fix.to);
        // Give React a few frames to commit the chip before believing the add.
        for (let i = 0; i < 12 && !hasAddress(row, fix.to); i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }

      if (!hasAddress(row, fix.to)) {
        pendingRecipientFix = null;   // do not retry every tick and re-toast
        console.warn('[ta] could not set the composer recipient; leaving', fix.from, 'in place');
        showToast('This reply is still addressed to ' + fix.from + '. Change it to '
          + fix.to + ' by hand before sending.', 'warning');
        return;
      }

      chipsIn(row)
        .filter((c) => chipAddress(c).toLowerCase() === fix.from.toLowerCase())
        .forEach((chip) => {
          const close = chip.querySelector(SEL_CHIP_CLOSE);
          if (close) close.click();
        });
      pendingRecipientFix = null;
      showToast('Reply re-addressed to ' + fix.to, 'success');
    } finally {
      recipientFixInFlight = false;
    }
  }

  // The quote is its own top-level child of the editor body, followed by the
  // quoted message; everything before it is the agent's typing area and their
  // signature. So: find that child, drop it and every sibling after it.
  //
  // Marked on the iframe once done so an agent who deliberately undoes the strip
  // keeps their quote instead of watching the next poll eat it again.
  function stripQuotedReply() {
    const frame = document.querySelector(SEL_EDITOR);
    if (!frame || frame.dataset.taQuoteStripped === '1') return;

    let body = null;
    try { body = frame.contentDocument && frame.contentDocument.body; } catch (e) { return; }
    if (!body) return;

    const kids = [...body.children];
    const cut = kids.findIndex((el) =>
      (el.innerText || '').split('\n').some((line) => QUOTE_DIVIDER.test(line)));
    // No divider yet: the body may still be filling in, so do NOT mark it done.
    if (cut === -1) return;

    kids.slice(cut).forEach((el) => el.remove());
    frame.dataset.taQuoteStripped = '1';
    console.log('[ta] quoted reply removed (' + (kids.length - cut) + ' blocks)');
  }

  // ===== ZIA TRANSLATION =====
  // Desk's own Zia translation, minus its modal. Used by the reply button beside
  // Save draft and by the per-message 🌐 buttons. Recorded live on 2026-10-18:
  //
  //   POST /ziagpt/assistance
  //   { content, actions: [{ type: 'TRANSLATE', language: 'FRENCH' }], departmentId }
  //   → { result: { language, text } }   text is plain, \n-separated, HTML-escaped
  //
  // `language` is a strict uppercase enum (422 on 'French', 'fr', 'FRANCE');
  // unsupported-but-real languages answer 400 LANGUAGE_NOT_SUPPORTED, and
  // bursts get 429. TA's "Prefer'd Language" is free-ish text and has been seen
  // holding a country ("France"), so names, countries and ISO codes all map.
  //
  // The signature is bracketed by title="sign_holder::start|end" divs; Zia sends
  // only what is above it, and so does this.
  const ZIA_LANGUAGES = {
    ENGLISH:             ['english', 'en', 'united kingdom', 'united states', 'usa', 'australia', 'canada', 'ireland', 'new zealand'],
    FRENCH:              ['french', 'francais', 'français', 'fr', 'france', 'belgium', 'belgique'],
    SPANISH:             ['spanish', 'espanol', 'español', 'es', 'spain', 'españa', 'mexico', 'méxico', 'argentina', 'colombia', 'chile', 'peru'],
    PORTUGUESE:          ['portuguese', 'portugues', 'português', 'pt', 'pt-br', 'portugal', 'brazil', 'brasil'],
    GERMAN:              ['german', 'deutsch', 'de', 'germany', 'deutschland', 'austria', 'österreich'],
    ITALIAN:             ['italian', 'italiano', 'it', 'italy', 'italia'],
    DUTCH:               ['dutch', 'nederlands', 'nl', 'netherlands', 'holland'],
    RUSSIAN:             ['russian', 'ru', 'russia'],
    POLISH:              ['polish', 'polski', 'pl', 'poland', 'polska'],
    TURKISH:             ['turkish', 'tr', 'turkey', 'türkiye'],
    ARABIC:              ['arabic', 'ar', 'saudi arabia', 'egypt', 'united arab emirates', 'uae', 'morocco'],
    JAPANESE:            ['japanese', 'ja', 'japan'],
    KOREAN:              ['korean', 'ko', 'korea', 'south korea'],
    CHINESE_SIMPLIFIED:  ['chinese', 'chinese simplified', 'simplified chinese', 'mandarin', 'zh', 'zh-cn', 'china'],
    CHINESE_TRADITIONAL: ['chinese traditional', 'traditional chinese', 'zh-tw', 'taiwan', 'hong kong'],
    HINDI:               ['hindi', 'hi', 'india'],
    GREEK:               ['greek', 'el', 'greece'],
    HEBREW:              ['hebrew', 'he', 'israel'],
    ROMANIAN:            ['romanian', 'ro', 'romania'],
    CZECH:               ['czech', 'cs', 'czech republic', 'czechia'],
    SWEDISH:             ['swedish', 'sv', 'sweden'],
    DANISH:              ['danish', 'da', 'denmark'],
    HUNGARIAN:           ['hungarian', 'hu', 'hungary'],
    UKRAINIAN:           ['ukrainian', 'uk', 'ukraine'],
    VIETNAMESE:          ['vietnamese', 'vi', 'vietnam', 'viet nam'],
    THAI:                ['thai', 'th', 'thailand'],
    INDONESIAN:          ['indonesian', 'id', 'indonesia', 'bahasa indonesia'],
    MALAY:               ['malay', 'ms', 'malaysia', 'bahasa melayu'],
    FILIPINO:            ['filipino', 'tagalog', 'tl', 'philippines'],
    URDU:                ['urdu', 'ur', 'pakistan'],
    TAMIL:               ['tamil', 'ta'],
    CROATIAN:            ['croatian', 'hr', 'croatia'],
    SLOVAK:              ['slovak', 'sk', 'slovakia'],
    SLOVENIAN:           ['slovenian', 'slovene', 'sl', 'slovenia'],
  };
  // The Country fallback. Two-letter codes are kept apart from the language
  // aliases above because the two ISO lists collide: AR is Argentina but
  // Arabic, IN India but nothing, CA Canada but Catalan, UK the country but
  // Ukrainian.
  const ZIA_LANGUAGE_BY_COUNTRY = {
    gb: 'ENGLISH', uk: 'ENGLISH', us: 'ENGLISH', au: 'ENGLISH', ca: 'ENGLISH', ie: 'ENGLISH', nz: 'ENGLISH',
    fr: 'FRENCH', be: 'FRENCH', lu: 'FRENCH', mc: 'FRENCH',
    es: 'SPANISH', mx: 'SPANISH', ar: 'SPANISH', co: 'SPANISH', cl: 'SPANISH', pe: 'SPANISH', ve: 'SPANISH',
    ec: 'SPANISH', uy: 'SPANISH', py: 'SPANISH', bo: 'SPANISH', cr: 'SPANISH', pa: 'SPANISH', do: 'SPANISH',
    gt: 'SPANISH', hn: 'SPANISH', sv: 'SPANISH', ni: 'SPANISH', pr: 'SPANISH',
    pt: 'PORTUGUESE', br: 'PORTUGUESE', ao: 'PORTUGUESE', mz: 'PORTUGUESE',
    de: 'GERMAN', at: 'GERMAN', it: 'ITALIAN', nl: 'DUTCH', ru: 'RUSSIAN', pl: 'POLISH', tr: 'TURKISH',
    sa: 'ARABIC', eg: 'ARABIC', ae: 'ARABIC', ma: 'ARABIC', qa: 'ARABIC', kw: 'ARABIC', jo: 'ARABIC',
    jp: 'JAPANESE', kr: 'KOREAN', cn: 'CHINESE_SIMPLIFIED', tw: 'CHINESE_TRADITIONAL', hk: 'CHINESE_TRADITIONAL',
    in: 'HINDI', gr: 'GREEK', cy: 'GREEK', il: 'HEBREW', ro: 'ROMANIAN', md: 'ROMANIAN', cz: 'CZECH',
    se: 'SWEDISH', dk: 'DANISH', hu: 'HUNGARIAN', ua: 'UKRAINIAN', vn: 'VIETNAMESE', th: 'THAI',
    id: 'INDONESIAN', my: 'MALAY', ph: 'FILIPINO', pk: 'URDU', hr: 'CROATIAN', sk: 'SLOVAK', si: 'SLOVENIAN',
  };
  const ZIA_LANGUAGE_BY_ALIAS = Object.entries(ZIA_LANGUAGES).reduce((acc, [zia, aliases]) => {
    aliases.forEach((a) => { acc[a] = zia; });
    return acc;
  }, {});

  function ziaLanguage(raw) {
    return ZIA_LANGUAGE_BY_ALIAS[String(raw || '').trim().toLowerCase()] || null;
  }

  // Preferred language first, then the member's country. Null means ask.
  function replyLanguageFor(user) {
    if (!user) return null;
    const fromLanguage = ziaLanguage(user.language);
    if (fromLanguage) return { language: fromLanguage, via: null };
    const country = String(user.country || '').trim().toLowerCase();
    const fromCountry = ZIA_LANGUAGE_BY_COUNTRY[country] || ziaLanguage(country);
    return fromCountry ? { language: fromCountry, via: `country ${user.country}` } : null;
  }

  const ziaLanguageLabel = (zia) => zia.charAt(0) + zia.slice(1).toLowerCase().replace(/_/g, ' ');

  // One Zia call. Same-origin through the agent's session; the result is
  // decoded because Zia HTML-escapes its plain-text output (&apos; and friends).
  async function ziaTranslate(content, language, departmentId) {
    const res = await zdPost('/ziagpt/assistance', {
      content,
      actions: [{ type: 'TRANSLATE', language }],
      departmentId,
    });
    const text = res && res.result && res.result.text;
    if (!text) throw new Error('Zia returned no text');
    const decoder = document.createElement('textarea');
    decoder.innerHTML = text;
    return decoder.value.replace(/\s+$/, '');
  }

  // Shown on every reply-translate click, preselected with the member's language
  // so confirming is one Enter, but any language can be chosen — English
  // included. Resolves to a Zia language, or null if closed.
  function pickReplyLanguage(anchor, preselect, note) {
    return new Promise((resolve) => {
      const r = anchor.getBoundingClientRect();
      const left = Math.max(8, Math.min(r.left, window.innerWidth - 280));
      const { modal, body, closeBtn } = createModal('taReplyLangModal', 'Translate reply to…', {
        style: `top:${Math.round(r.bottom + 6)}px;left:${Math.round(left)}px;width:270px;`,
        noDrag: true,
      });
      const info = document.createElement('div');
      info.style.cssText = `font-size:12px;color:${THEME.muted};margin-bottom:10px;line-height:1.4;`;
      info.textContent = note;
      const select = document.createElement('select');
      select.style.cssText = 'width:100%;padding:6px;font-size:13px;margin-bottom:12px;';
      select.innerHTML = Object.keys(ZIA_LANGUAGES)
        .map((zia) => `<option value="${zia}"${zia === preselect ? ' selected' : ''}>${escapeHtml(ziaLanguageLabel(zia))}</option>`).join('');
      const go = document.createElement('button');
      go.type = 'button';
      go.textContent = '🌐 Translate';
      go.style.cssText = `width:100%;padding:7px;border:none;border-radius:5px;background:${THEME.primary};color:#fff;cursor:pointer;font-size:13px;`;
      body.append(info, select, go);

      let done = false;
      const finish = (value) => { if (done) return; done = true; modal.remove(); resolve(value); };
      go.addEventListener('click', () => finish(select.value));
      select.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(select.value); }
        if (e.key === 'Escape') { e.preventDefault(); finish(null); }
      });
      closeBtn.onclick = () => finish(null);
      select.focus();
    });
  }

  const SEL_COMPOSE_RIGHT = '[class*="-composebox-rightContainer"]';
  const SEL_SIGN_START    = '[title="sign_holder::start"]';

  function injectReplyTranslate() {
    const right = document.querySelector(SEL_COMPOSE_RIGHT);
    if (!right || right.querySelector('.ta-reply-translate')) return;
    const btn = document.createElement('button');
    btn.className = 'ta-reply-translate';
    btn.type = 'button';
    btn.textContent = '🌐 Translate';
    btn.title = 'Translate the reply (member\'s language preselected) and insert it above the original';
    btn.style.cssText = 'flex:0 0 auto;align-self:center;margin-right:8px;padding:3px 9px;line-height:1.4;'
      + 'border:1px solid rgba(128,128,128,0.45);border-radius:5px;background:transparent;color:inherit;cursor:pointer;font-size:12px;';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      translateReply(btn).catch((err) => {
        console.warn('[translate] reply failed:', err.message);
        showToast('Translation failed: ' + err.message, 'error');
      });
    });
    right.insertBefore(btn, right.firstChild);
  }

  // The reply text above the signature, line breaks intact. innerText needs
  // layout, so the nodes are cloned into an off-screen box in the top document —
  // never into the editor, where even a momentary node would touch the draft.
  function replyTextAboveSignature(body) {
    const sign = body.querySelector(SEL_SIGN_START);
    const nodes = sign
      ? [...sign.parentNode.childNodes].slice(0, [...sign.parentNode.childNodes].indexOf(sign))
      : [...body.childNodes];
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:-99999px;top:0;width:600px;white-space:normal;';
    nodes.forEach((n) => box.appendChild(n.cloneNode(true)));
    // Desk ends every line's div with a placeholder <br> that innerText counts
    // as a second newline. A <br> that is a blank line's only child stays.
    box.querySelectorAll('br').forEach((br) => { if (!br.nextSibling && br.previousSibling) br.remove(); });
    document.body.appendChild(box);
    const text = box.innerText;
    box.remove();
    return text.trim();
  }

  async function translateReply(btn) {
    const ticketId = currentTicketId;
    const frame = document.querySelector(SEL_EDITOR);
    const body = frame && frame.contentDocument && frame.contentDocument.body;
    if (!body) { showToast('Open the reply editor first.', 'warning'); return; }

    let content = replyTextAboveSignature(body);
    if (!content) { showToast('The reply is empty.', 'warning'); return; }

    const user = getDisplayUser();
    const resolved = replyLanguageFor(user);
    const note = !user ? 'No member is loaded for this ticket.'
      : resolved ? `Member: ${ziaLanguageLabel(resolved.language)}${resolved.via ? ` (from ${resolved.via} — no preferred language)` : ''}.`
      : user.language ? `Preferred language "${user.language}" is not one Zia can translate to.`
      : 'This member has no preferred language or usable country.';
    const language = await pickReplyLanguage(btn, resolved ? resolved.language : null, note);
    if (!language || !isCurrentTicket(ticketId) || !body.isConnected) return;
    content = replyTextAboveSignature(body);   // the agent may have typed meanwhile
    if (!content) return;

    const departmentId = (ticketMetaCache[ticketId] || {}).departmentId;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '🌐 Translating…';
    try {
      const text = await ziaTranslate(content, language, departmentId);
      // The editor may have closed, or the agent moved on, while Zia worked.
      if (!isCurrentTicket(ticketId) || !body.isConnected) return;

      const lines = text.split('\n');
      const doc = body.ownerDocument;
      const block = doc.createElement('div');
      // Translation first, then a ***** separator, then the agent's original.
      block.innerHTML = lines.map((l) => `<div>${l.trim() ? escapeHtml(l) : '<br>'}</div>`).join('')
        + '<div><br></div><div>*****</div><div><br></div>';
      // Same container replyTextAboveSignature read from, so the block lands
      // directly above the original text and never inside the signature.
      const sign = body.querySelector(SEL_SIGN_START);
      const container = sign ? sign.parentNode : body;
      container.insertBefore(block, container.firstChild);
      console.log(`[translate] reply → ${language} (${content.length} chars)`);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  function tendComposer() {
    repairComposerRecipients().catch((e) => console.warn('[ta] recipient repair failed:', e.message));
    try { stripQuotedReply(); } catch (e) { console.warn('[ta] quote strip failed:', e.message); }
    try { injectReplyTranslate(); } catch (e) { console.warn('[ta] reply translate inject failed:', e.message); }
  }

  // ===== SPA NAVIGATION =====
  // Desk is a single-page app: pushState replaces the ticket without a reload.
  function hookNavigation() {
    const fire = () => setTimeout(checkTicketChange, 150);
    const origPush = history.pushState;
    history.pushState = function () { const r = origPush.apply(this, arguments); fire(); return r; };
    const origReplace = history.replaceState;
    history.replaceState = function () { const r = origReplace.apply(this, arguments); fire(); return r; };
    window.addEventListener('popstate', fire);
    // Belt and braces: some Desk transitions do not go through history at all.
    setInterval(checkTicketChange, 1500);
  }

  function checkTicketChange() {
    const id = getZohoTicketId();
    if (!id) {
      // Remove the rail entirely. Removing only the booking card left a rail that
      // injectPanels considered present and would not repair.
      const rail = document.getElementById('taRail');
      if (rail) rail.remove();
      currentTicketId = null;
      return;
    }
    // Repair the rail every tick — injectPanels is a no-op when it is intact — and
    // gate the expensive reload purely on the ticket changing. Keying the reload
    // off a DOM element is what turned a missing card into a request loop.
    injectPanels();
    if (id === currentTicketId) return;
    loadTicket(id);
  }

  // ===== BOOT =====
  // The token observer must be installed at document-start, before Desk's own
  // bundle captures references to fetch/XHR — otherwise its writes bypass our
  // patch and the token is never seen. Everything else waits for a body to
  // attach the panel to.
  installTokenObserver();
  console.log('[ta] MWR Zoho Tools loaded');

  function start() {
    installRailDrag();
    hookNavigation();
    checkTicketChange();
    // Desk re-renders the conversation list on SPA nav and lazy load, so the
    // per-message buttons have to be re-applied, as the Freshdesk mount loop did.
    setInterval(injectConversationTranslate, 1500);
    // The reply composer is mounted by Desk whenever the agent opens it, so it
    // is watched the same way. Faster than the panel loop because the quote has
    // to go before the agent starts typing into the body above it.
    setInterval(tendComposer, 500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
