const { JSDOM } = require('jsdom');

// ─── Strip HTML tags from a string ───────────────────────────────────────────
function stripHtml(str) {
  if (!str || typeof str !== 'string') return str ?? '—';
  return str.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '—';
}

// ─── Extract href from an HTML string ────────────────────────────────────────
function extractHref(str) {
  if (!str) return null;
  const match = str.match(/href=['"]([^'"]+)['"]/);
  return match ? match[1] : null;
}

// ─── Format gateway cell: "NMI<br>[<small><strong>Credit Card</strong></small>]"
// → "NMI / Credit Card"
function formatGateway(str) {
  if (!str) return '—';
  const clean = stripHtml(str).replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim();
  return clean || '—';
}

// ─── Parse the Zeal AI reconfirmation anchor from the actions cell ─────────
// TA renders the anchor with a status-specific icon: icon-clock text-warning =
// initiated, fa-check text-success = confirmed, text-danger = failed.
// Returns a structured { status, title, date } so the UI can render its own
// glyph (TA's icon-clock font isn't loaded in Freshdesk).
function extractAiReconfirmation(actionsCell) {
  if (!actionsCell || typeof actionsCell !== 'string') return null;
  const anchorMatch = actionsCell.match(/<a[^>]*zealAiBookingPopupBtn\d+[^>]*>[\s\S]*?<\/a>/);
  if (!anchorMatch) return null;
  const html = anchorMatch[0];
  const titleMatch = html.match(/title=["']([^"']+)["']/);
  const dateMatch  = html.match(/getAizealBookingDetail\(\s*\d+\s*,\s*['"]([^'"]+)['"]/);
  let status = 'initiated';
  if (/text-success/.test(html))      status = 'confirmed';
  else if (/text-danger/.test(html))  status = 'failed';
  else if (/text-warning/.test(html)) status = 'initiated';
  return {
    status,
    title: titleMatch ? titleMatch[1] : 'AI Reconfirmation',
    date:  dateMatch  ? dateMatch[1]  : null,
  };
}

// ─── Parse DataTables row into structured booking object ─────────────────────
// These are positional indices into TA's bookings DataTable, so they break
// silently whenever TA adds a column: nothing throws, every field past the
// insertion point just holds its neighbour's value. That happened — TA inserted
// column 27 "Cruise Supplier Net", which pushed everything after it down by one
// and surfaced as "Check-In: Kagoshima" (the destination city) in the booking
// panel and note.
//
// The map below was re-derived from the live table headers on 2026-09-16, not
// adjusted by guesswork. 0–26 were unaffected and are unchanged. If this drifts
// again, read `table thead th` on /admin/bookings rather than counting by hand:
// the headers name every column, and the non-orderable set in bookingService
// (also header-derived) is a second, independent check on the same alignment.
function parseDataRow(row) {
  const v = (i) => {
    const val = row[i];
    if (val === null || val === undefined || val === '-' || val === '') return null;
    if (typeof val === 'string') return val.trim() || null;
    return val;
  };

  return {
    // Identifiers
    detailUrl:              extractHref(row[0]),
    aiReconfirmation:       extractAiReconfirmation(row[0]),
    bookingDate:            v(1),
    internalBookingId:      v(2),
    supplierId:             v(3),
    primaryMember:          stripHtml(v(4)),
    primaryMemberUrl:       extractHref(row[4]),
    instance:               stripHtml(v(5))?.replace('<br>', '').trim() || null,
    turboUser:              v(6),
    guestName:              v(7),
    productType:            v(8),   // Hotel / Flight / Transfer / Activities / etc.
    supplierName:           v(9) ? stripHtml(v(9)) : null,
    supplierRoomType:       v(10),
    mwrRoomType:            v(11),
    bookingStatus:          stripHtml(v(12)),
    gateway:                formatGateway(row[13]),
    refundable:             v(14),
    transactionId:          v(15),
    currency:               v(16),
    memberCountry:          v(17),

    // Pricing
    totalPrice:             v(18),
    publicPrice:            v(19),
    memberPriceLessCredits: v(20),
    memberPrice:            v(21),
    redeemedTCs:            v(22),
    redeemedLPs:            v(23),
    memberSavings:          v(24),
    earnedTC:               v(25),
    netPrice:               v(26),
    cruiseSupplierNet:      v(27),
    netPlusFactor:          v(28),
    pAndL:                  v(29),
    turboDiscount:          v(30),
    // 31 is "Price Update in Revalidation", deliberately unnamed.
    membershipPrice:        v(32),
    tripProtectionPrice:    v(33),
    healthInsurancePrice:   v(34),

    // Destination & dates
    destinationCountry:     v(35),
    destinationCity:        v(36),
    checkIn:                v(37),
    checkOut:               v(38),
    locationFrom:           v(39),
    locationTo:             v(40),
    returnLocationFrom:     v(41),
    returnLocationTo:       v(42),
    // 43 Donation, 44 Failure Reason — unused.

    // Voucher link — present for activity bookings (Viator etc.), col 45
    voucherUrl: (() => {
      const cell = row[45];
      if (!cell || typeof cell !== 'string') return null;
      const match = cell.match(/href=["']([^"']+)["'][^>]*title=["']View Voucher["']|title=["']View Voucher["'][^>]*href=["']([^"']+)["']/);
      return match ? (match[1] || match[2]) : null;
    })(),
  };
}

// ─── Earliest TA-formatted date in a string ───────────────────────────────────
// TA writes dates into supplier text as "Oct 06, 2026". Returns that string for
// the earliest one, verbatim, or null.
const TA_DATE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2}),\s+(\d{4})\b/g;
function earliestTaDate(text) {
  if (!text) return null;
  let best = null;
  for (const m of text.matchAll(TA_DATE)) {
    const t = Date.parse(`${m[1]} ${m[2]}, ${m[3]}`);
    if (!Number.isNaN(t) && (!best || t < best.t)) best = { t, s: m[0] };
  }
  return best ? best.s : null;
}

// ─── Parse booking detail page HTML ──────────────────────────────────────────
// Returns cleaned HTML + structured hotel fields for email building.
function parseBookingHtml(html) {
  const dom = new JSDOM(html);
  const doc = dom.window.document;

  const body = doc.querySelector('.card .body') || doc.querySelector('.body');
  if (!body) return { cleanHtml: '<p>Could not parse booking details.</p>', details: {} };

  // ── Helper: get text after a <strong> label ───────────────────────────────
  const getField = (labelText) => {
    const strongs = [...body.querySelectorAll('strong')];
    const strong = strongs.find(s => s.textContent.trim().toLowerCase().startsWith(labelText.toLowerCase()));
    if (!strong) return null;
    // Text is either a sibling span, next sibling text node, or parent p's remaining text
    const parent = strong.closest('p') || strong.parentElement;
    if (!parent) return null;
    // Clone and remove the strong to get the remaining text
    const clone = parent.cloneNode(true);
    clone.querySelectorAll('strong').forEach(s => s.remove());
    // Also remove <small> for bed types (we'll keep it separately)
    const small = clone.querySelector('small');
    const smallText = small?.textContent?.trim() || null;
    small?.remove();
    const text = clone.textContent.replace(/\s+/g, ' ').trim();
    return text || null;
  };

  // ── Hotel name ────────────────────────────────────────────────────────────
  // First <strong> inside the Hotel/Getaway section (after <h5>Hotel</h5>
  // or <h5>Getaway</h5>). Getaway packages use the same property layout but
  // a different section heading.
  const h5s = [...body.querySelectorAll('h5')];
  const hotelH5 = h5s.find(h => {
    const t = h.textContent.trim().toLowerCase();
    return t === 'hotel' || t === 'getaway' || t.startsWith('getaway');
  });
  let hotelName = null;
  let hotelAddress = null;
  let hotelPhone = null;

  if (hotelH5) {
    // hotel name is in the first <strong> after the h5
    let el = hotelH5.nextElementSibling;
    while (el && !hotelName) {
      const strong = el.querySelector('strong');
      if (strong) hotelName = strong.textContent.trim();
      el = el.nextElementSibling;
    }
    // address is in the <span> after the map link paragraph
    el = hotelH5.nextElementSibling;
    let foundMap = false;
    while (el) {
      if (el.textContent.includes('View Map')) { foundMap = true; el = el.nextElementSibling; continue; }
      if (foundMap && el.tagName === 'P' && !hotelAddress) {
        hotelAddress = el.textContent.trim();
        el = el.nextElementSibling;
        // Phone is the next <p>. TA prints whatever the supplier gave it, often
        // several numbers in one line ("5960596509400, 596596509400, 596509400")
        // or grouped with spaces ("81 45 680 3322"); the old digits-and-spaces
        // test rejected every comma list. Kept verbatim so no number is lost.
        const phoneText = el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
        if (/^[+\d][\d\s,()+\-./]*$/.test(phoneText) && phoneText.replace(/\D/g, '').length >= 6) {
          hotelPhone = phoneText;
        }
        break;
      }
      el = el.nextElementSibling;
    }
  }

  // ── Structured fields ─────────────────────────────────────────────────────
  const checkIn      = getField('Check-in:');
  const checkOut     = getField('Check-out:');
  const roomDetails  = getField('Room Details:');
  const guestName    = getField('Guest Name(s):');
  const vendorConf   = body.querySelector('.cls_api_booking_id')?.textContent?.trim()
                       || getField('Vendor confirmation number:');
  const reservation  = getField('Reservation:');
  const requests     = getField('Requests for the hotel:');
  const arrivalTime  = getField('Estimated Time of Arrival:');

  // Bed types — keep <small> text too
  const bedStrong = [...body.querySelectorAll('strong')].find(s => s.textContent.trim().startsWith('Bed Types'));
  let bedTypes = null;
  if (bedStrong) {
    const p = bedStrong.closest('p') || bedStrong.parentElement;
    if (p) bedTypes = p.textContent.replace('Bed Types:', '').replace(/\s+/g, ' ').trim();
  }

  // Adults / Child / Room
  const adultsStrong = [...body.querySelectorAll('strong')].find(s => s.textContent.trim().startsWith('Adults:'));
  let paxLine = null;
  if (adultsStrong) {
    const p = adultsStrong.closest('p') || adultsStrong.parentElement;
    if (p) paxLine = p.textContent.replace(/\s+/g, ' ').trim();
  }

  // ── Flight fields ─────────────────────────────────────────────────────────
  const departAirline  = getField('Depart Airline');
  const returnAirline  = getField('Return Airline');
  const pnr            = getField('PNR No.');
  const ticketNo       = getField('Ticket No.');

  // ── Car fields ────────────────────────────────────────────────────────────
  const carAirline        = getField('Airline:');
  const carFlightNumber   = getField('Flight Number:');
  const carFlightInfo     = (carAirline && carFlightNumber) ? carAirline + ' ' + carFlightNumber : (carAirline || carFlightNumber);
  const carVehicle        = getField('Car:');

  // Pickup / Dropoff — parse the h5 sections
  const getTransportSection = (label) => {
    const h5 = [...body.querySelectorAll('h5')].find(h => h.textContent.trim() === label);
    if (!h5) return null;
    const lines = [];
    let el = h5.nextElementSibling;
    let count = 0;
    while (el && count < 4) {
      const t = el.textContent.replace(/\s+/g, ' ').trim();
      if (t) lines.push(t);
      el = el.nextElementSibling;
      count++;
    }
    return lines.join(' · ') || null;
  };
  const pickupDetails  = getTransportSection('Pickup Details');
  const dropoffDetails = getTransportSection('Dropoff Details');

  // ── Transfer fields ───────────────────────────────────────────────────────
  const transferFrom        = getField('From:');
  const transferTo          = getField('To:');
  const transferDate        = getField('Transfer Date:');
  const transferFlightTrain = getField('Flight or Train Number:');
  const transferVehicle     = getField('Vehicle:');
  const transferCarrier     = getField('Title:');
  const transferCarrierEmail = getField('Email:');
  const transferCarrierPhone = getField('Phone:');

  // ── Ground fields ─────────────────────────────────────────────────────────
  const departCompany = getField('Depart Companies:');

  // ── Cancellation policy ───────────────────────────────────────────────────
  // The policy sentence is in the supplier's language (French, Spanish,
  // Japanese, Korean, English all seen), so nothing is inferred from its words —
  // refundability comes from the list's Refundable column. What IS stable is the
  // date: TA always injects it as "Oct 06, 2026", and it is when the penalty
  // starts. Several tiers can appear, so the earliest one is the deadline.
  const cxlH5 = h5s.find(h => /cancellation\s+policy/i.test(h.textContent));
  let cancellationPolicy = null;
  if (cxlH5) {
    const parts = [];
    for (let el = cxlH5.nextElementSibling; el && el.tagName !== 'H5'; el = el.nextElementSibling) {
      const t = el.textContent.replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    }
    cancellationPolicy = parts.join(' ') || null;
  }
  const cancellationDeadline = earliestTaDate(cancellationPolicy);

  // Remove T&Cs, billing, scripts, styles, modals, forms
  ['script', 'style', '.modal', '.important_note_banner', 'form', 'link'].forEach(sel => {
    body.querySelectorAll(sel).forEach(el => el.remove());
  });

  body.querySelectorAll('.confirmation_billling_info, .billing_info, .TripProtection').forEach(el => el.remove());

  // Work on HTML string for reliable phrase-based cleanup
  let cleanedHtml = body.innerHTML;

  // 1. Extract Hotel Cancellation Policy block (save before stripping)
  const cancelMatch = cleanedHtml.match(/(<h5[^>]*>[^<]*[Hh]otel\s+[Cc]ancellation\s+[Pp]olicy[^<]*<\/h5>[\s\S]*)/i);
  const cancellationPolicyHtml = cancelMatch ? cancelMatch[1] : null;

  // 2. Strip T&C phrase and everything after it
  const tcPhrase = 'By proceeding with this reservation';
  const tcIdx = cleanedHtml.indexOf(tcPhrase);
  if (tcIdx !== -1) cleanedHtml = cleanedHtml.slice(0, tcIdx);

  // 3. Also strip from terms h5 if still present
  const termsH5 = cleanedHtml.search(/<h5[^>]*>[^<]*terms and conditions[^<]*<\/h5>/i);
  if (termsH5 !== -1) cleanedHtml = cleanedHtml.slice(0, termsH5);

  // 4. Re-append cancellation policy
  if (cancellationPolicyHtml) {
    cleanedHtml += '<div style="margin-top:12px;">' + cancellationPolicyHtml + '</div>';
  }

  return {
    cleanHtml: cleanedHtml.trim(),
    details: {
      hotelName,
      hotelAddress,
      hotelPhone,
      checkIn,
      checkOut,
      roomDetails,
      bedTypes,
      paxLine,
      guestName,
      vendorConf,
      reservation,
      requests,
      arrivalTime,
      // Flight-specific
      departAirline,
      returnAirline,
      pnr,
      ticketNo,
      // Car-specific
      carFlightInfo,
      carVehicle,
      pickupDetails,
      dropoffDetails,
      // Transfer-specific
      transferFrom,
      transferTo,
      transferDate,
      transferFlightTrain,
      transferVehicle,
      transferCarrier,
      transferCarrierEmail,
      transferCarrierPhone,
      // Ground-specific
      departCompany,
      // Hotel cancellation
      cancellationPolicy,
      cancellationDeadline,
    },
  };
}

module.exports = { parseDataRow, parseBookingHtml, stripHtml, extractHref };
