# Zoho Desk — endpoint reference for the overlay

How the Tampermonkey overlay talks to Zoho Desk. Everything here is **same-origin
from inside the `desk.zoho.com` agent page**: no OAuth, no API-console client, no
marketplace install. Session cookie + `orgId` header is the whole auth story for
reads; writes add a CSRF header.

Org: **MWR LIFE `914515468`**, `.com` data centre. Portal slug: `mwrlife`.

## Base

```
/supportapi/zd/mwrlife/api/v1
```

The paths and payloads mirror the **documented REST v1 API** — so Zoho's public API
docs are a valid reference for request/response shapes, even though we never touch
the public `desk.zoho.com/api/v1` host or an OAuth token.

## URL shapes

| Thing | Shape |
|---|---|
| Ticket detail | `https://desk.zoho.com/agent/mwrlife/customer-support/tickets/details/{ticketId}` |
| List view | `https://desk.zoho.com/agent/mwrlife/customer-support/tickets/list/{slug}` |
| `{ticketId}` | long internal id, e.g. `1260212000047145349` — this is what the API takes |
| Display number | `#415512` — only in `document.title`, never in the URL |

## Headers

| Header | Value | When |
|---|---|---|
| `orgId` | `914515468` | **every** call — omitting it returns `422 UNPROCESSABLE_ENTITY` "The value passed for the 'orgId' parameter is invalid." |
| `Content-Type` | `application/json` | writes |
| `X-ZCSRF-TOKEN` | copied verbatim from Desk's own writes | writes — see "Write token" below |

`credentials: 'same-origin'` on every `fetch`.

## Verified reads (200, cookie + orgId only)

| Call | Notes |
|---|---|
| `GET /tickets/{id}` | full ticket: `subject`, `status`, `statusType`, `priority`, `contactId`, `threadCount`, `commentCount`, `departmentId`, … |
| `GET /tickets/{id}/threads?limit=n` | `{data:[…]}`, **newest first**. Carries only a truncated `summary` — not full content. Per-thread: `direction` (`in`/`out`), `to`, `cc`, `bcc`, `fromEmailAddress`, `createdTime`, `isDescriptionThread` |
| `GET /tickets/{id}/threads/{threadId}` | full thread: `content` (complete body), `attachments`, `replyTo`, `isContentTruncated`, `fullContentURL`, plus all list fields |
| `GET /tickets/{id}/comments?limit=n` | `{data:[…]}` |
| `GET /agents?limit=n` | `{data:[{zuid, emailId, firstName, lastName, name, status, roleId, photoURL}]}` — agent-name resolution + reply signature |
| `GET /search?searchStr=…&module=tickets&limit=n&from=n&sortBy=relevance` | `{data:[ticket…]}` — duplicate search. See "Duplicate search" below |

`GET /agents/me` does **not** exist (404). Resolve the logged-in agent by matching
against `/agents`.

### Priority, team, assignee — measured live 2026-09-17 (ticket 584425, restored)

| Call | Notes |
|---|---|
| `GET /organizationFields?module=tickets` | `{data:[field…]}`; the `apiName:"priority"` field is a Picklist whose `allowedValues` are `{value, colorCode}`: `-None-`, High, Medium, Low, Urgent, EMERGENCY. Org-configurable — read it, don't hardcode |
| `GET /agents?limit=100&from=n&status=ACTIVE&departmentIds={id}` | paged by 100 (`from` is 1-based). Agent `id` is what `assigneeId` takes. Also `isLightAgent`, `isZiaAgent`, `isConfirmed`, `rolePermissionType`. Customer Support: 121 active, 7 light, 2 Zia, 1 unconfirmed |
| `GET /departments/{id}/teams` | `{teams:[{id, name, agents:[agentId…], derivedAgents, subTeams, departmentId}]}` — 14 teams. `GET /teams` returns the same; `GET /teams?departmentId=` is 422 |
| `PATCH /tickets/{id}` `{priority}` | a value sets it; **`null` clears it**; `"-None-"` is stored as that literal string (reads back `"-None-"`, not null) |
| `PATCH /tickets/{id}` `{teamId, assigneeId}` | both kept when the agent is a member of the team |
| same, agent **not** in the team | **200, and the assignee is silently dropped** (`assigneeId` reads back null). Never trust the status — compare the response |
| `PATCH /tickets/{id}` `{assigneeId: null}` / `{teamId: null}` | unassigns / clears the team; the other field is untouched |

A ticket read carries `priority`, `teamId`, `assigneeId` (null when unset) and
`departmentId`; the full ticket does not embed an `assignee` object, so names come
from `/agents`. The PATCH response is the updated ticket.

### Reading a ticket's text — three traps

1. **`ticket.description` is often `null`.** Thread text is the normal source, not
   a fallback.
2. **The threads list gives only a truncated `summary`.** Full body requires the
   per-thread detail call.
3. **`isDescriptionThread` was `false` on every thread observed.** Do not use it to
   find the customer's original message — filter `direction === 'in'` and take the
   oldest (the list is newest-first).

The thread-detail fields `to` / `cc` / `bcc` / `fromEmailAddress` / `replyTo` are
what the reply composer needs, so Phase 3 has its inputs already.

## Writes

`POST /tickets/{id}/comments` — internal note. Body (REST v1 shape):

```json
{ "content": "<html>", "contentType": "html", "isPublic": false }
```

Returns `401 UNAUTHORIZED` without a valid `X-ZCSRF-TOKEN`.

`POST /tickets/{id}/sendReply` — customer/supplier reply. **Body contract
established by probing the validator, not from docs** (2026-09-13):

```json
{ "content": "<html>", "contentType": "html", "channel": "EMAIL",
  "fromEmailAddress": "\"MWR Life Support\"<support@mwrlife.com>",
  "to": "someone@example.com", "subject": "…" }
```

- **Mandatory:** `content`, `channel` (`EMAIL`; anything else → `invalid`),
  `fromEmailAddress`. With those three present the call reached `404 URL_NOT_FOUND`
  against a fake ticket id — i.e. the body validated and only the ticket was
  missing.
- **`to` is NOT mandatory** — it defaults to the ticket's contact. That is exactly
  why the supplier-email flow must set it explicitly, or the mail would go to the
  customer.
- **`to` and `cc` are comma-separated STRINGS.** Passing an array returns
  `INVALID_DATA → /to:invalid` (or `/cc:invalid`).
- **`subject` is not a parameter at all** — `422 "An extra parameter 'subject' is
  found"`. Zoho takes the subject from the ticket. A supplier that demands an exact
  subject format (goglobal, w2m, priceline, restel) therefore needs the ticket
  subject renamed before sending.
- **`fromEmailAddress` must be the bare address**, not `"Name"<addr>` — see
  Sender addresses below.
- Probing technique: **body validation runs before the ticket-existence check**,
  so posting to `000000000000000001` reports missing fields one at a time with no
  possibility of sending mail. Errors come back as
  `{errorCode:'INVALID_DATA', errors:[{fieldName:'/content', errorType:'missing'}]}`.
- `fromEmailAddress` is not hardcoded: the overlay reads it from the ticket's own
  latest outbound thread (`direction === 'out'`), falling back to any thread that
  has one.

## Write token — how writes are authorised

Every write needs:

```
X-ZCSRF-TOKEN: crmcsrfparam=<window.desk_urls.csrf_token>
```

**The parameter is `crmcsrfparam`, not `deskcsrfparam`** (shared Zoho CRM
infrastructure). That single detail is the difference between working writes and
`401 "You are not authenticated to perform this operation"`. Verified against a
nonexistent ticket id, where auth passing shows up as `404 URL_NOT_FOUND`:

| call | with `deskcsrfparam=` | with `crmcsrfparam=` |
|---|---|---|
| `POST /tickets/{id}/comments` | 401 | **404** |
| `POST /tickets/{id}/sendReply` | 401 | **404** |
| `PATCH /tickets/{id}` | 401 | **404** |

A raw token with no `param=` prefix returns `422` complaining about the format of
`x-zcsrf-token`, which is how the header name was confirmed in the first place.

**Read the token fresh from the page on every write.** An earlier implementation
observed the header on Desk's own outgoing writes and cached it. That is
unreliable: Desk emits the header only when it happens to write, so the cached
copy goes stale — measured at zero captures across a full ticket navigation — and
writes then fail with 401 long after they had been working.

**`unsafeWindow` is required.** Tampermonkey sandboxes `window` whenever `@grant`
is used, so `window.desk_urls` is undefined inside the script and only
`unsafeWindow.desk_urls` reaches the page global. The same applies to `orgId`,
which had been silently falling through to a hardcoded constant that happened to
be correct.

## Open items

- ~~CSRF token source~~ — **RESOLVED 2026-09-13, see "Write token" below.**
- ~~Merge endpoint~~ — **NOT NEEDED.** Reading the Freshdesk implementation showed
  `/merge-ticket` never called Freshdesk's native merge either: it posted a note on
  the survivor carrying the chosen message, posted a pointer note on the other, and
  closed it. The overlay reproduces exactly that, so merge needs only `comments` +
  a status update — both same-origin and agent-attributed. Zoho's own undocumented
  merge is not involved.
- **Closing a ticket — VERIFIED LIVE 2026-09-13.** `PATCH /tickets/{id}` with
  `{status:'Closed'}` works. Confirmed by a real merge: ticket #577860 came back
  `status:'Closed'`, `statusType:'Closed'`, `closedTime:'2026-09-13T06:45:04Z'`.
  PATCH is the verb; `"Closed"` is the literal status string for this org.

## DOM anchoring rule

Classes are build-hashed (`zd_v2a69d467274`) but every hashed class sits next to a
stable semantic one:

```
zd_v2-detailviewlayout-rightPanel
zd_v2-rightpanelwidgets-rhsextension
zd_v2-conversationlistwrapper-posRel
```

Semantic `data-id` / `data-test-id` values also exist (`ConversationList`,
`AppContainer`, `statusContainer`).

**Match on the `-<component>-<part>` suffix or on `data-id`. Never on a hash.**

The booking panel avoids this entirely by being viewport-anchored on `document.body`
rather than injected into Zoho's rail.

## Recon technique

Desk is an SPA, so the devtools network panel shows nothing after a hard
navigation. Patch `window.fetch` and `XMLHttpRequest.prototype.open/send` in-page,
then navigate *within* the app. A page reload clears the patch — persist captures to
`sessionStorage` as they happen.

Probe writes only against a deliberately nonexistent ticket id (e.g.
`000000000000000001`), which cannot create anything.

## Backend calls must use GM_xmlhttpRequest

Verified in-page on 2026-09-13: a page-origin `fetch()` from `desk.zoho.com` to
`https://mwr-new-booking-server.onrender.com/health` fails with
`TypeError: Failed to fetch` — Desk's CSP blocks it. Every Render call therefore
goes through `GM_xmlhttpRequest` with `@connect mwr-new-booking-server.onrender.com`.
Only Zoho's own same-origin API is reachable with plain `fetch`.


## Duplicate search

Two sources, and **neither is sufficient alone**:

1. **`ticket_bookings` (DB)** — exact, but only covers tickets an agent has
   already opened with the overlay running. A duplicate that just arrived has
   never been viewed, so it is simply not in the table.
2. **Zoho `/search`** — covers everything, but matches loosely.

The overlay queries both and merges, deduping by ticket id and unioning a
`matchedBy` label per row (`linked booking`, `booking ID`, `supplier ref`,
`member email`, `manual search`).

### Search behaviour — measured, not assumed (2026-09-13)

- **Accepted params:** `searchStr`, `module`, `limit`, `from`, `sortBy`.
  **`statusType` is rejected** (`422 Extra query parameter`) — open/closed
  filtering must happen client-side on the `statusType` field.
- **Closed tickets are included by default.** One probe returned 4 results, all
  `Closed`.
- **Matching is fuzzy and needs verification.** Searching a booking ref returned
  tickets that do not contain it; a short numeric (`12345`) returned 20 results of
  noise. The overlay filters results to those whose
  `subject + description + lastThread.summary` actually contains the needle —
  the same guard `freshdeskService.searchTicketsStrict` applied. Manual searches
  skip verification, since the agent typed the term deliberately.
- **One term is not enough.** Live example: booking ID `412468` verified to a
  single ticket (#571713), while supplier ref `GO31086415-33726973-A(US)` found
  **two** (#571713 + #571719) — a real duplicate pair the booking-ID search missed
  because #571719 never quotes the internal ID. Searching all available refs and
  merging is what catches these.
- **Results are rich enough to render directly:** `ticketNumber`, `subject`,
  `status`, `statusType`, `createdTime`, plus embedded `assignee`
  (`firstName`/`lastName`/`emailId`) and `contact` objects. No separate agent-map
  lookup is needed, unlike the Freshdesk path which called `fetchAgentMap()`.
- `webUrl` on a result is the **legacy** `ShowHomePage.do#Cases/dv/{id}` form —
  build the agent URL from the ticket id instead.

DB-linked rows carry no `statusType`, so the overlay enriches up to 6 of them with
a `GET /tickets/{id}` before applying the open/closed filter.


## Sender addresses for sendReply

`GET /mailReplyAddress?departmentId={id}` — the department's configured reply
addresses. `departmentId` is mandatory (422 without it); `ticketId` is ignored.

Each row: `address`, `displayName`, `isActive`, `isVerified`, `isDepartmentDefault`,
`serviceProviderType`.

**Only `isActive && isVerified` addresses may be used as `fromEmailAddress`.** On
the production Customer Support department, 6 rows exist but only 3 are active and
one of those (`events@mwrlife.com`) is unverified — so 2 are actually usable:

| address | display name |
|---|---|
| `support@mwrlife.com` | MWR Life Support |
| `member@traveladvantage.com` | Travel Advantage Support |

**Send the BARE address.** Threads *display* the composite form
`"Display Name"<address>`, but sendReply rejects it with
`INVALID_DATA → /fromEmailAddress:invalid`. Only `member@traveladvantage.com`
style validates. Use the display name for the picker label only.

**Do NOT derive the From address from the ticket's threads.** The first
implementation took the latest outbound thread's `fromEmailAddress` and fell back
to "any thread that has one" — on a ticket whose only thread is inbound, that
resolves to the **customer's own address**, which Zoho rejects with
`INVALID_DATA`. (A silent success there would have been considerably worse than
the error.) Threads are now used only as a *preference hint*: if the ticket has
already replied from a configured address, that one is pre-selected.

Selection order: prior outbound address (if it matches a configured one) →
`isDepartmentDefault` → first active+verified. The agent sees a From dropdown and
can override, because the active identities are meaningfully different.

### Reading validation failures

`INVALID_DATA` responses carry `errors:[{fieldName:'/x', errorType:'missing'}]`.
The top-level message is only "The data is invalid due to validation
restrictions", which is undiagnosable on its own — always surface `errors[]`.


## Chat tickets

A chat ticket has `ticket.channel === 'Chat'` and exactly one thread with
`channel === 'ONLINE_CHAT'`. The transcript lives in that thread's `content`
(fetch the thread detail — the list only has a truncated summary).

**Structure**, measured on #578243 (84 lines / 1927 chars):

- The first handful of lines are the conversation, already one line per
  speaker / timestamp / message:
  `Question` · `le cote sncf …` · `12 Sep, 9:13 PM` · `il y a t il …` ·
  `Taha N` · `9:46 PM` · `De quelle destination …`
- Everything from a line matching `/^visitor'?s info\b/i` onward is a metadata
  table (Chat Duration, In Time, End Time, Waiting Time, Brand). That was ~90% of
  the content here. **Cut there** — it must not be translated or posted.
- The speaker/timestamp/message cycle is NOT strictly regular (a label line like
  "Question" can precede a message with no timestamp), so do not model it as a
  fixed repeating unit.

**Translation approach.** Because lines already separate speaker, time and
message, translating line by line preserves attribution and ordering for free —
which is what most of Freshdesk's `TRANSLATE_CHAT_PROMPT` rules existed to
protect. Timestamps are passed through untouched (Google reformats them);
everything else is batched under 1200 chars per `/translate` call.

**Google 429s routinely** from Render's shared egress IP — a live check returned
`provider:"groq"`, i.e. the LLM fallback answered. An LLM does **not** reliably
preserve line counts, so a batch is only trusted when the returned count matches
what was sent; otherwise the overlay retries one line at a time, so a merged line
can never reattribute text to a different speaker.

Lines that fail to translate keep their original text, and this is **reported**:
a toast plus a count in the header. An early version fell back silently and
labelled untranslated French as "Translated", which is worse than an error.

**Placement:** the control is injected per message in the conversation list, not
in a side panel. Anchors (semantic suffixes, never build hashes):
`-conversationlist-listContainer` is one conversation entry,
`-richtextcontent-` its body, `-iconbutton-icon_button_center` Desk's own icon
button, and `-commentlistitemcommon-contentWrapper` the flex row the button is
appended to. Desk's own action holder is `-subtablistitemwebcommon-visibleOnHover`
and only appears on hover, so the button goes in the wrapper instead to stay
visible. Re-applied on a 1.5s interval because Desk re-renders the list.

Verified: the extractor returns exactly the 7 conversation lines from #578243
with the visitor-info table trimmed.

**Not yet seen in the wild:** bot greetings repeated in several languages
separated by `-`, which Freshdesk's prompt deduplicated. If the new chat widget
produces them, line-by-line will emit the duplicates and a dedup pass is needed.


## TA member links — one is derivable, one is not

| link | pattern | derivable from the numeric id? |
|---|---|---|
| Open Full Profile | `/admin/account/viewCustomer/<numeric id>` | **yes** |
| Login as User | `/admin/account/webadminCustomerLogin/<opaque 32-char token>` | **NO** |

The login URL takes a per-customer token, not the id. `webadminCustomerLogin/{id}`
was a long-standing guess (an open item in the Freshdesk backlog) and links to
nothing.

**Why it looked intermittent:** it depends on where the member came from.

- From a **booking** — `userService.parseUserHtml` scrapes the real link out of
  the profile page (`a[href*="webadminCustomerLogin"]`), so it is correct.
- From a **search** — `findUser` results have no login link, so the overlay used
  to synthesise the numeric form. Wrong every time, but only on this path.

The automatic email fallback added in 0.9.0 made the broken path far more common,
which is what surfaced it.

**Rule: never synthesise the login URL.** After picking a member from search,
fetch `GET /user/:id` (already exists, returns `parseUserHtml` output) and take
the genuine `loginLink` from there. Verified live: that route returns a 32-char
token link. `viewCustomer/{id}` may still be built from the id.

Note `server.js` bulk-confirm still synthesises the numeric form for the
Freshdesk path — obsolete, but the same bug if that code is ever revived.


## Note size limit — 32 KB

`POST /tickets/{id}/comments` rejects content over roughly **32000** with
`422 INVALID_DATA → /content:invalid`. Binary-searched against a nonexistent
ticket: 31882 accepted, 32038 rejected.

This is what broke Merge in. A real email body carrying inline base64 images is
comfortably over the limit, while the 8 KB body used in the first probe was under
it — so the payload validated in testing and failed in use.

The budget is **UTF-8 bytes, not characters**. A Cyrillic or accented transcript
costs two bytes per character, so a 40000-character Cyrillic note fails even
though a character count would call it fine. Verified: raw 422, truncated to
29999 bytes 404.

The overlay caps at 30000 bytes in one `postComment()` helper that every note
path goes through — booking note, member note, both merge notes and the chat
translation — so no call site can forget it. Over-long content is trimmed on a
byte budget with a notice pointing at the source ticket.

Not the cause, for the record: `PATCH /tickets/{id}` with `{status:'Closed'}`
returns **200** on a real ticket, `"Closed"` is a valid status for this org, and
there are no mandatory-on-close fields (only `contactId`, `subject` and `status`
are mandatory at all).


## Customer email — use the CONTACT, not the ticket

`ticket.email` is whatever the channel recorded. On tickets **migrated from
Freshdesk** that is the old routing address, e.g.
`traveladvantagecommember@mwrlife.freshdesk.com`, while the customer's real
address sits on the contact record.

Observed on #567300: `ticket.email` was the Freshdesk routing address, while
`GET /contacts/{contactId}` gave `tachkinova@inbox.ru` for TATIANA TASHKINOVA.
Seeding the member lookup and the duplicate search from `ticket.email` therefore
searched a system address — matching nothing, or worse, matching every migrated
ticket.

**Resolution order:** `contact.email` → `contact.secondaryEmail` →
`ticket.email`, each rejected if it fails a basic address shape or matches a
helpdesk system domain (`*.freshdesk.com`, `*.zohodesk.com`). If nothing usable
remains, the member lookup falls back to the contact's name.

Scope: across the 12 most recent tickets `ticket.email` was genuine every time,
so this only bites migrated tickets — a large historical set. Preferring the
contact is harmless on new tickets, where both values agree.


## Reassigning a ticket's contact

Both writes are supported (probed against nonexistent ids, which fail on the id
rather than the body):

| call | body | result on fake id |
|---|---|---|
| `PATCH /contacts/{id}` | `{firstName, lastName}` or `{email}` | 422 "This contact ID is invalid" — body accepted |
| `PATCH /tickets/{id}` | `{email}` | 404 — body accepted |

`ticket.email` is the reply-to address, so setting it repoints replies at the
member's real address. On migrated tickets this is what replaces the inherited
Freshdesk routing address.

### Shared mailboxes create placeholder contacts

Mail relayed through `member@traveladvantage.com` lands on a contact whose own
`lastName` is literally that address — confirmed, and the address matches two
contacts. Every such ticket therefore hangs off one placeholder record, so
replies and history attach to the wrong person.

Those addresses must never be treated as a customer identity. `SHARED_MAILBOXES`
covers `member|support|info|help|noreply|bookings@traveladvantage.com|mwrlife.com`
alongside the helpdesk system domains.

### Find or create, then repoint

| step | call | notes |
|---|---|---|
| find | `GET /contacts/search?email=…` | `searchStr` is rejected; an unknown address returns **204 No Content**, not an empty 200 |
| create | `POST /contacts` | only `lastName` is mandatory (`422 /lastName:missing` on an empty body) |
| repoint | `PATCH /tickets/{id}` | `{contactId, email}` |

**Contact names ARE written, onto the linked contact only** (changed 2026-09-16).
The old rule was "never write names — they are cosmetic and may have been
curated". That held while the sync merely repointed a ticket at an existing
contact. It stopped holding once the contact carrying the conversation is the one
the sync just inserted: a placeholder record is named after the mailbox the mail
was relayed through, so an agent replying to a contact called
"member@traveladvantage.com" cannot tell who they are writing to.

`PATCH /contacts/{id} {firstName, lastName}` is applied to that one contact and
nothing else. `lastName` is mandatory on a contact, so it is never blanked — it
falls back to the first name the same way creation does. A name that already
matches is left alone, and a failure is logged and swallowed: a cosmetic name
must never fail the address repoint.

Automatic reassignment runs only when the ticket currently sits on a placeholder
contact — the genuinely broken state — and only when the member was identified
from a booking, an exact email match, or an explicit agent pick. Everything else
waits for the button.


## The native reply composer — measured 2026-09-16

### To comes from `ticket.email`

Not the contact record, not the thread. Proven on #133346, a migrated ticket
where all three disagree:

| source | value |
|---|---|
| `ticket.email` | `traveladvantagecommember@mwrlife.freshdesk.com` |
| `contact.email` | `elevaci86@gmail.com` |
| **composer To** | `traveladvantagecommember@mwrlife.freshdesk.com` |

Opening the composer fires exactly one Desk read, `GET /tickets/{id}`.

`PATCH /tickets/{id} {email}` **persists** — verified end to end on a live
ticket (`before` → `probe@example.com` → restored), not merely "the body
validated against a fake id". But Desk reads `ticket.email` once at page load and
never again, so a composer opened after the PATCH still addresses the old
recipient. That staleness, not the write, was the bug.

### Composer anchors

Semantic suffixes, per the DOM anchoring rule. Build hashes are never matched.

| anchor | what |
|---|---|
| `-composebox-composeRow` | one recipient row (From / To / Cc) |
| `-emailtag-item` | one recipient chip |
| `-tag-text` | the address inside a chip |
| `-tag-close` | a real `<button>` that removes the chip |
| `-tokenlist-placeholder` | the row's address input |
| `iframe.KB_Editor_iframe` | the reply body — same-origin, `contentDocument` editable |

**Drive the chips, never write their text.** React owns them: setting `-tag-text`
directly changes what the agent SEES without changing what Desk SENDS, which is
strictly worse than a stale address. Verified working:

- **add** — focus `-tokenlist-placeholder`, set `.value` through the
  `HTMLInputElement.prototype` setter (React swallows a direct assignment as a
  no-op), fire `input`, then Enter as `keydown`/`keypress`/`keyup`. A chip
  appears.
- **remove** — `.click()` the chip's `-tag-close` button.

The input only materialises once the row has been focused, and a bare
`row.click()` is not enough — dispatch `mousedown`/`mouseup`/`click`.

Target chips by **matching the exact stale address**, never by row position. That
is what keeps the repair off the From row (which carries a configured MWR
address, never the customer's) and off a Cc the agent added by hand.

### The quoted block

Desk pastes the quoted history into the body under a divider:

```
---- on Wed, 16 Sep 2026 10:04:11 +0200 "MWR Life Support"<support@mwrlife.com> wrote ----
```

**"Prefaced by `----`" is not a safe rule.** One real body carries three dash
runs — measured on #587984 at lines 5, 20 and 80: the live signature's own
32-dash rule, the divider, and the quoted copy's rule. Cutting at the first line
starting with `----` deletes the agent's phone list and
`member@traveladvantage.com`. Match the divider shape:

```js
/^\s*-{3,}\s*on\b.*\bwrote\s*-{3,}\s*$/i
```

In the DOM it is clean: the divider is its own top-level child of the editor
body, the quoted message follows it, and everything before it is the agent's
typing area and signature. So the strip is "find that child, remove it and every
sibling after it". Do not mark the frame done when no divider is found — the body
may still be filling in.

### Not an option: the org setting

Setup → Channels → Email → Advanced Configuration answers **"You do not have
permission to access this page"** on an agent account. Whatever quote setting
lives there cannot be read or flipped from here, which is why the overlay owns
this.

## Ticket Type custom field
`cf_ticket_type` (label "Ticket Type", custom Picklist). Read as `ticket.cf.cf_ticket_type` (null when unset); write `PATCH /tickets/{id}` with `{ cf: { cf_ticket_type: 'Reservation' } }`. Value is singular `Reservation`. `classification` is a separate standard field (Question, Problem, Feature, Others, General Support, Travel Support, Financial Support).

## Zia reply translation (measured 2026-10-18, #613421)
What Desk's own Writing Assistance → Translate calls. Same-origin, so `zdPost` works; no Google/Groq.

`POST /ziagpt/assistance`
Body `{ content: "<plain text, \n lines>", actions: [{ type: "TRANSLATE", language: "FRENCH" }], departmentId }`
Response `{ result: { language, text }, service: { model: "zlabs-qwen35-122B-v1", type: "ZOHO" } }`. `text` is HTML-escaped (`&apos;`).

`language` is a strict uppercase enum. 422 INVALID_DATA on `French`, `fr`, `FRANCE`, `CHINESE`.
- 200: ENGLISH FRENCH SPANISH PORTUGUESE GERMAN ITALIAN DUTCH RUSSIAN POLISH TURKISH ARABIC JAPANESE KOREAN CHINESE_SIMPLIFIED CHINESE_TRADITIONAL HINDI GREEK HEBREW ROMANIAN CZECH SWEDISH DANISH HUNGARIAN UKRAINIAN VIETNAMESE THAI INDONESIAN MALAY FILIPINO TAGALOG URDU TAMIL CROATIAN SLOVAK SLOVENIAN
- 400 LANGUAGE_NOT_SUPPORTED: FINNISH NORWEGIAN BULGARIAN PERSIAN BENGALI SERBIAN ESTONIAN LATVIAN LITHUANIAN
- 422: SWAHILI. Untested (hit 429): CATALAN MONGOLIAN ALBANIAN.
- ~20 calls in a few seconds → 429.

Zia sends only the text above the signature, which the editor brackets with `<div title="sign_holder::start">` … `<div title="sign_holder::end">`.
