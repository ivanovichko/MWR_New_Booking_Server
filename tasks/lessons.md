# Lessons

## Diagnose before coding
When the user reports a symptom ("hitting 429 for X"), explain the root cause and
the options first — do not open an editor and start patching. Wait for them to
pick a direction. Editing files on a bare bug report reads as "randomly coding".

## "No caller" is not "dead"

Session 22: I deleted the whole Zoho Desk *extension* backend
(`zohoDeskService`, `zohoTicketActionService`, the `/zoho/*` action routes,
`zoho_sessions`) because the overlay never calls it. Wrong reason. It was
**dormant, not obsolete** — the extension is the shape MWR would buy if they
license the app, and its org-level OAuth write path is exactly what the overlay
cannot do.

Before deleting code with no live caller, separate the two cases:

- **Obsolete** — the thing it served is gone and is not coming back
  (Freshdesk). Delete.
- **Dormant** — the thing it served is blocked, unfinished, or waiting on a
  commercial decision (the marketplace approval). Keep, and say why in a comment.

The tell is *why* it has no caller. "Superseded by a better approach" still
needs the question asked: superseded for us, or superseded for everyone? And
when a plan proposes deleting a whole subsystem, name the consequence in the
plan in plain terms — "this ends the extension as a product option" — not just
the file list. I listed the files and got a "go" that was never consent to that.


## Positional column maps break silently

Session 24: the booking panel showed **"Check-In: Kagoshima"** — the destination
city in the date field. TA had inserted one column, **27 "Cruise Supplier Net"**,
into the bookings DataTable. Every `parseDataRow` index from 27 up was then one
low, so each field quietly held its neighbour's value. Nothing threw. Nothing
logged. The only symptom was a city where a date belonged, and only because those
two happen to look different — the shifted *prices* (netPlusFactor, P&L, turbo
discount) were wrong too and looked perfectly plausible.

The rules that follow:

- **Re-derive the whole map from the source of truth, never patch the one field
  that was reported.** Shifting `checkIn` alone would have fixed the visible
  symptom and left every price silently wrong.
- **Find the insertion point, don't infer the offset.** `table thead th` on
  /admin/bookings names all 46 columns. Counting cells by hand, or reasoning
  "looks like +1", is how the next one gets missed.
- **Look for a second, independent check on the same alignment.** The
  non-orderable set in `buildDataTableParams` turned out to be header-derived
  too, and confirmed the insertion at 27 by itself: the stale list was the live
  one with +1 applied from 27 up, minus 27. Two sources agreeing beats one source
  plus confidence.
- **Check the siblings.** The other positional map (`reservationHistoryList` in
  server.js, 11 columns) has the same failure mode, so it was verified in the
  same pass rather than waiting to become its own bug report. It was fine.

A vendor's column order is not an API. Where the code depends on one, say so in a
comment and name where the truth lives.

## A fix that is not deployed is not a fix (2026-09-17)

"Check-In: Ivry-Sur-Seine" came back a day after the column map was re-derived.
The re-derivation was correct — it was simply never committed, so Render was
still running the old map. Time went into re-checking the parser before
`git status` showed the fix sitting in the working tree.

- **On a "still broken" report for something already fixed, check shipping
  before code:** `git status` / `git log -- <file>`, then whether Render has the
  commit. Only re-open the logic once the fix is known to be live.
- **Finish a backend fix with the deploy question.** Render builds from GitHub
  and pushes need the user's word, so say explicitly "this does nothing until it
  is pushed" rather than reporting the fix as done.

## Never read "the current ticket" after an await (2026-09-17)

Opening ticket A and moving to B while A's booking lookup was in flight wrote
A's booking into B's `ticket_bookings` row — permanently, since B then resolved
to it on every visit — and auto-repointed B's Desk contact at A's member. Every
async flow re-read `currentTicketId` / `currentTicketMeta` after awaiting TA or
Render, and a cold Render holds that window open for ~30s. The same shape was in
the manual booking picks, the other-tickets cache, and the merge and supplier
email modals, which outlive navigation.

- **In an SPA, pin the entity at the start of every async flow** and write only
  to the pinned id. Globals may drive rendering, never writes.
- **After each await, check the pin is still current before touching shared
  state or the screen.** Writes that are correct for the pinned entity may still
  go ahead; state and UI for the new one must not be touched.
- **Anything that outlives navigation (modals, timers, `.then`) pins when it
  starts**, not when the user finally clicks.
- **Prove a race by reproducing it on the old code first.** The jsdom harness
  that navigates mid-request showed the two bad writes before the fix and none
  after — a stronger claim than reading the diff.

## Show the interaction model before building it (2026-09-17)

"Draggable, but pinned together" was built as one stack moving as a unit. What
was meant was panels that dock around TA Booking and can be rearranged. The
words fit both; I picked one and built it, and the whole drag module was thrown
away.

- **For UI interaction models — layouts, drag behaviour, what a toggle
  persists — show the candidate shapes as previews and let the user pick before
  writing code.** A three-option ASCII preview settled "snap to sides vs free
  offsets vs reorder in a column" in one answer.
- **Test layout in a real browser, not only jsdom.** jsdom has no layout; the
  anchor drift only showed up in Chrome, and so did its cause.
- **Pin down every axis of a movement model separately.** "Snap to sides" was
  chosen, but it left open whether a docked panel is fixed along the edge or
  free along it; I assumed fixed (stacked from the top) and it had to be redone
  as free-sliding. Ask per axis: which sides, and how much freedom along each.
- **Know what a background tab does not run.** ResizeObserver and
  requestAnimationFrame deliver nothing in a hidden tab. Anything that must hold
  while a page loads out of sight has to be driven synchronously by the code
  that changes the DOM, with observers as a supplement.
