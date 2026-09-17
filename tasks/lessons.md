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
