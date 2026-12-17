/**
 * Portfolio data API for thmizh21.github.io
 *
 * Keeps the log entries and visitor suggestions in this Google Sheet,
 * and emails you each new suggestion.
 *
 * Set up once:
 *   1. Make a new Google Sheet, then Extensions > Apps Script.
 *   2. Paste this whole file over Code.gs and save.
 *   3. Pick "setup" in the function menu and press Run. Allow the permissions.
 *      The execution log prints your owner key. Keep it private.
 *   4. Deploy > New deployment > Web app.
 *      Execute as: Me.   Who has access: Anyone.
 *   5. Copy the web app URL (ends in /exec) into SHEET_API in index.html.
 *
 * Lost the key? Run "newOwnerKey" to make a new one (the old one stops working).
 */

const LOGS = "Logs";
const SUGG = "Suggestions";
const CATS = ["games", "books", "podcasts", "rabbitholes", "music"];
const MAX_ENTRY_BYTES = 20000;
const MAX_SUGG_PER_HOUR = 30;   // across all visitors
const MAX_EMAILS_PER_DAY = 50;  // stays under Gmail's daily limit for scripts

function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  sheet_(ss, LOGS, ["id", "cat", "entry", "created", "updated"]);
  sheet_(ss, SUGG, ["id", "at", "cat", "title", "by", "why", "from"]);
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty("OWNER_KEY")) props.setProperty("OWNER_KEY", makeKey_());
  Logger.log("Your owner key: " + props.getProperty("OWNER_KEY"));
}

function newOwnerKey() {
  const key = makeKey_();
  PropertiesService.getScriptProperties().setProperty("OWNER_KEY", key);
  Logger.log("Your new owner key: " + key);
}

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || "";
  if (action === "logs") return out_({ ok: true, logs: readLogs_() });
  return out_({ ok: true });
}

function doPost(e) {
  let req;
  try { req = JSON.parse((e && e.postData && e.postData.contents) || "{}"); }
  catch (err) { return out_({ ok: false, code: "bad_request" }); }
  if (!req || typeof req !== "object") return out_({ ok: false, code: "bad_request" });

  try {
    switch (req.action) {
      case "suggest": return out_(suggest_(req.item));
      case "check": return out_({ ok: isOwner_(req.key) });
      case "save": return owner_(req, () => saveEntry_(req.id, req.entry));
      case "delete": return owner_(req, () => deleteRow_(LOGS, req.id));
      case "suggestions": return owner_(req, () => ({ ok: true, items: readSugg_() }));
      case "dismiss": return owner_(req, () => deleteRow_(SUGG, req.id));
      default: return out_({ ok: false, code: "bad_request" });
    }
  } catch (err) {
    console.error(err);
    return out_({ ok: false, code: "error" });
  }
}

/* ---------- owner actions ---------- */

function owner_(req, fn) {
  if (!isOwner_(req.key)) return out_({ ok: false, code: "forbidden" });
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return out_(fn()); } finally { lock.releaseLock(); }
}

function isOwner_(key) {
  const real = PropertiesService.getScriptProperties().getProperty("OWNER_KEY");
  if (!real || typeof key !== "string" || !key) return false;
  // compare hashes so the time taken doesn't depend on how much of the key matched
  return hash_(key) === hash_(real);
}

function saveEntry_(id, entry) {
  if (!okId_(id) || !entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, code: "bad_request" };
  if (CATS.indexOf(entry.cat) < 0) return { ok: false, code: "bad_request" };
  const json = JSON.stringify(entry);
  if (Utilities.newBlob(json).getBytes().length > MAX_ENTRY_BYTES) return { ok: false, code: "too_big" };
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOGS);
  const row = findRow_(sh, id), now = Date.now();
  if (row) sh.getRange(row, 2, 1, 4).setValues([[entry.cat, json, sh.getRange(row, 4).getValue() || now, now]]);
  else sh.appendRow([id, entry.cat, json, now, now]);
  return { ok: true, id: id };
}

function deleteRow_(name, id) {
  if (!okId_(id)) return { ok: false, code: "bad_request" };
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  const row = findRow_(sh, id);
  if (row) sh.deleteRow(row);
  return { ok: true };
}

function readLogs_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOGS);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues().map(function (r) {
    try {
      const e = JSON.parse(r[2]);
      e.id = String(r[0]);
      return e;
    } catch (err) { return null; }
  }).filter(function (e) { return e && CATS.indexOf(e.cat) >= 0; });
}

function readSugg_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SUGG);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 7).getValues().map(function (r) {
    return { id: String(r[0]), at: Number(r[1]) || 0, cat: String(r[2]), title: unsafe_(r[3]), sub: unsafe_(r[4]), why: unsafe_(r[5]), from: unsafe_(r[6]) };
  });
}

/* ---------- visitor suggestions ---------- */

function suggest_(item) {
  if (!item || typeof item !== "object") return { ok: false, code: "bad_request" };
  if (item.website) return { ok: true }; // hidden field that only bots fill in
  const cat = String(item.cat || "");
  const title = clean_(item.title, 120);
  if (CATS.indexOf(cat) < 0 || !title) return { ok: false, code: "bad_request" };
  const by = clean_(item.sub, 120), why = clean_(item.why, 1000), from = clean_(item.from, 60);

  const cache = CacheService.getScriptCache();
  const hourKey = "s" + Math.floor(Date.now() / 3600000);
  const n = Number(cache.get(hourKey) || 0);
  if (n >= MAX_SUGG_PER_HOUR) return { ok: false, code: "busy" };
  cache.put(hourKey, String(n + 1), 3600);

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const id = Utilities.getUuid().replace(/-/g, "").slice(0, 20);
    SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SUGG)
      .appendRow([id, Date.now(), cat, safe_(title), safe_(by), safe_(why), safe_(from)]);
    mail_(cat, title, by, why, from);
    return { ok: true };
  } finally { lock.releaseLock(); }
}

function mail_(cat, title, by, why, from) {
  const props = PropertiesService.getScriptProperties();
  const day = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
  const sent = props.getProperty("mail_day") === day ? Number(props.getProperty("mail_n") || 0) : 0;
  if (sent >= MAX_EMAILS_PER_DAY || MailApp.getRemainingDailyQuota() < 1) return;
  props.setProperties({ mail_day: day, mail_n: String(sent + 1) });
  const names = { games: "Video games", books: "Books", podcasts: "Podcasts", rabbitholes: "Rabbit holes", music: "Music" };
  const body = "New suggestion for your " + names[cat] + " log\n\n" +
    title + (by ? "\n" + by : "") + (why ? "\n\nWhy: " + why : "") +
    "\n\nFrom: " + (from || "a visitor") +
    "\n\nAll suggestions are in your sheet: " + SpreadsheetApp.getActiveSpreadsheet().getUrl();
  MailApp.sendEmail({
    to: Session.getEffectiveUser().getEmail(),
    subject: "Portfolio suggestion: " + title.replace(/[\r\n]+/g, " ").slice(0, 80),
    body: body,
    name: "Portfolio"
  });
}

/* ---------- helpers ---------- */

function sheet_(ss, name, head) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) { sh.appendRow(head); sh.setFrozenRows(1); }
  return sh;
}

function findRow_(sh, id) {
  if (!sh || sh.getLastRow() < 2) return 0;
  const ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return i + 2;
  return 0;
}

function okId_(id) { return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id); }

function clean_(v, max) { return String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max); }

// stop text that starts with = + - @ from running as a sheet formula
function safe_(v) { return /^[=+\-@\t\r]/.test(v) ? "'" + v : v; }
function unsafe_(v) { v = String(v == null ? "" : v); return /^'[=+\-@\t\r]/.test(v) ? v.slice(1) : v; }

function hash_(s) { return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)); }

function makeKey_() { return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ""); }

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
