/**
 * Wedding RSVP: invitation lookup + reply.
 *
 *  action=lookup  name=<what the guest typed>
 *    -> { ok, members:[{id, name, guestSeat}] }  the guest's invitation
 *    -> { ok:false, error:'not_found' | 'ambiguous' }
 *  action=submit  name=<same>  email  note  members=<JSON [{id, attending, meal, diet, guestName}]>
 *    -> accepted only if every id belongs to that invitation (no extra people).
 *
 * Who is on an invitation:
 *  - If the guest's "Party" cell is filled: everyone in Tiers 1-3 with the same Party value.
 *  - Otherwise: the guest, plus a row named "<guest name> +1" (same Relationship) as a guest seat.
 *
 * Setup: Wedding RSVPs > Extensions > Apps Script, replace everything with this file, Save,
 * then Deploy > Manage deployments > Edit (pencil) > Version: New version > Deploy.
 */
var GUEST_LIST_ID = '1-HqXkMgED_U4fvw8kSxNlFhV6z_omS2dN2i6mPbuGcg';
var GUEST_TAB = 'MASTER LIST';
var ALLOWED_TIERS = ['Tier 1', 'Tier 2', 'Tier 3'];
var HEADERS = ['Submitted', 'Looked up as', 'Guest', 'Attending', 'Meal', 'Dietary needs', '+1 name', 'Email', 'Note', 'Update?'];

function doPost(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'lookup') return reply(lookup(p));
  if (p.action === 'submit') {
    var lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try { return reply(submit(p)); } finally { lock.releaseLock(); }
  }
  return reply({ ok: false, error: 'bad_request' });
}

function lookup(p) {
  var res = resolveParty(clean(p.name));
  if (!res.ok) return res;
  return { ok: true, members: res.members.map(function (m) {
    return { id: m.id, name: m.guestSeat ? 'Guest of ' + res.lead.display : m.display, guestSeat: m.guestSeat };
  }) };
}

function submit(p) {
  var typed = clean(p.name);
  var res = resolveParty(typed);
  if (!res.ok) return res;
  var replies;
  try { replies = JSON.parse(p.members || '[]'); } catch (err) { return { ok: false, error: 'bad_request' }; }
  if (!replies.length || replies.length > res.members.length) return { ok: false, error: 'too_many' };

  var byId = {};
  res.members.forEach(function (m) { byId[m.id] = m; });
  var seen = {};
  for (var i = 0; i < replies.length; i++) {
    var id = String(replies[i].id);
    if (!byId[id] || seen[id]) return { ok: false, error: 'not_on_invitation' };
    seen[id] = true;
  }

  var log = logSheet();
  var g = res.guests, now = new Date();
  replies.forEach(function (r) {
    var m = byId[String(r.id)];
    var going = r.attending === 'Yes';
    var guestName = m.guestSeat ? clean(r.guestName) : '';
    var already = !!String(getCell(g, m.row, 'RSVP Status') || '').trim();
    log.appendRow([now, typed, m.guestSeat ? 'Guest of ' + res.lead.display : m.display,
                   going ? 'Yes' : 'No', going ? clean(r.meal) : '', going ? clean(r.diet) : '',
                   guestName, clean(p.email), clean(p.note), already ? 'Yes' : '']);
    setCell(g, m.row, 'RSVP Status', going ? 'Yes' : 'No');
    setCell(g, m.row, 'RSVP Date', now);
    setCell(g, m.row, 'Meal Choice', going ? clean(r.meal) : '');
    setCell(g, m.row, 'Dietary Restrictions', going ? clean(r.diet) : '');
  });
  return { ok: true };
}

// ---- invitation lookup ----

function resolveParty(typed) {
  if (!typed) return { ok: false, error: 'not_found' };
  var g = loadGuests();
  var hits = findGuest(g.list, typed).filter(function (x) { return !x.isPlusOneRow; });
  if (!hits.length) return { ok: false, error: 'not_found' };
  if (hits.length > 1) return { ok: false, error: 'ambiguous' };
  var lead = hits[0], members;
  if (lead.party) {
    members = g.list.filter(function (x) { return x.party === lead.party; });
  } else {
    members = [lead].concat(g.list.filter(function (x) {
      return x.isPlusOneRow && x.rel === lead.rel && x.plusOneOf === lead.rawFirst;
    }));
  }
  return { ok: true, guests: g, lead: lead, members: members.map(function (x) {
    return { id: String(x.row), row: x.row, display: x.display, guestSeat: x.isPlusOneRow };
  }) };
}

function loadGuests() {
  var sheet = SpreadsheetApp.openById(GUEST_LIST_ID).getSheetByName(GUEST_TAB);
  var values = sheet.getDataRange().getValues();
  var hRow = -1;
  for (var i = 0; i < Math.min(values.length, 10); i++) {
    if (values[i].indexOf('Name') !== -1 && values[i].indexOf('Last Name') !== -1) { hRow = i; break; }
  }
  if (hRow < 0) throw new Error('Guest List header row not found');
  var col = {};
  values[hRow].forEach(function (h, j) { if (h) col[String(h).replace(/\s*\(Optional\)\s*$/i, '').trim()] = j; });
  var list = [];
  for (var r = hRow + 1; r < values.length; r++) {
    var row = values[r];
    var first = String(row[col['Name']] || '').trim();
    var tier = String(row[col['Tier (1-5)']] || '');
    if (!first || !ALLOWED_TIERS.some(function (t) { return tier.indexOf(t) === 0; })) continue;
    var last = String(row[col['Last Name']] || '').trim();
    var plus = first.match(/^(.*?)\s*\+\s*1$/);
    list.push({
      row: r + 1, rawFirst: norm(first), first: norm(first), last: norm(last),
      display: (first + ' ' + last).trim(),
      rel: String(row[col['Relationship']] || '').trim(),
      party: col['Party'] !== undefined ? String(row[col['Party']] || '').trim() : '',
      isPlusOneRow: !!plus, plusOneOf: plus ? norm(plus[1]) : ''
    });
  }
  return { sheet: sheet, col: col, list: list };
}

// Exact full name first; otherwise first-word match against guests with no last name on file.
function findGuest(list, typed) {
  var n = norm(typed), firstWord = n.split(' ')[0];
  var exact = list.filter(function (g) { return n === (g.last ? g.first + ' ' + g.last : g.first); });
  if (exact.length) return exact;
  return list.filter(function (g) { return !g.last && firstWord === g.first; });
}

// ---- helpers ----

function logSheet() {
  var log = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var first = log.getLastRow() ? log.getRange(1, 1, 1, HEADERS.length).getValues()[0] : [];
  if (first.join('|') !== HEADERS.join('|')) {
    if (log.getLastRow() > 1) { log = SpreadsheetApp.getActiveSpreadsheet().insertSheet('RSVPs (by guest)', 0); }
    log.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    log.setFrozenRows(1);
  }
  return log;
}

function getCell(g, row, header) {
  var j = g.col[header];
  return j === undefined ? '' : g.sheet.getRange(row, j + 1).getValue();
}

function setCell(g, row, header, value) {
  var j = g.col[header];
  if (j !== undefined) g.sheet.getRange(row, j + 1).setValue(value);
}

function norm(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9' +-]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Trim, cap length, and stop text being read as a spreadsheet formula.
function clean(v) {
  v = String(v || '').trim().slice(0, 1000);
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
