/**
 * Storage shared by the app's API (functions/api) and the Claude connector
 * (mcp/): accounts, the ledger and task list layouts in KV, and the task
 * "ops" log that lets the connector change a list without an open page
 * overwriting it. Both bind the same KV namespace as `LEDGER`.
 */

export const MAX_REMINDERS = 400;
export const MAX_GROUPS = 100;
export const MAX_AREAS = 200;
export const USERNAME = /^[a-z0-9_]{3,20}$/;

export const str = (v, cap) => (typeof v === "string" ? v.slice(0, cap) : "");

/* ---------------- passwords ---------------- */

const enc = new TextEncoder();
export const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function hashPassword(password, salt, iter) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
  return b64(bits);
}

export function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* Username and password check with the same lockout as the app's sign-in:
   10 misses lock the name for 15 minutes. Returns { user } or { error }. */
export async function checkLogin(env, username, password) {
  username = str(username, 40).trim().toLowerCase();
  const failKey = `fail:${username}`;
  const fails = Number(await env.LEDGER.get(failKey)) || 0;
  if (fails >= 10) return { error: "too_many_attempts" };
  const user = await getUser(env, username);
  const ok = user && typeof password === "string" &&
    sameString(await hashPassword(password, unb64(user.salt), user.iter), user.hash);
  if (!ok) {
    await env.LEDGER.put(failKey, String(fails + 1), { expirationTtl: 900 });
    return { error: "bad_login" };
  }
  if (fails) await env.LEDGER.delete(failKey);
  return { user };
}

/* ---------------- accounts ---------------- */

export const getUser = (env, name) => (USERNAME.test(name || "") ? env.LEDGER.get(`user:${name}`, "json") : null);

export async function getSocial(env, name) {
  const s = (await env.LEDGER.get(`social:${name}`, "json")) || {};
  return { friends: s.friends || [], incoming: s.incoming || [], outgoing: s.outgoing || [] };
}

/* Where your day starts and ends, as clock hours 0-23. Equal means a full
   24 hours; otherwise it runs from start up to end, past midnight if needed.
   `tz` is the IANA time zone the page last reported, so "today" can be
   worked out away from the page (the connector). */
export const DEFAULT_DAY = { start: 5, end: 5 };
export const hour = (v) => (Number.isInteger(v) && v >= 0 && v <= 23 ? v : null);
/* The signal share (1-99) at which a day turns from red to green. Unset: 67. */
export const goodPct = (v) => (Number.isInteger(v) && v >= 1 && v <= 99 ? v : null);
export function validTz(tz) {
  if (typeof tz !== "string" || !tz || tz.length > 64) return "";
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch { return ""; }
}
export async function getPrefs(env, name) {
  const p = (await env.LEDGER.get(`prefs:${name}`, "json")) || {};
  const d = p.day || {};
  return {
    day: hour(d.start) == null || hour(d.end) == null ? { ...DEFAULT_DAY } : { start: d.start, end: d.end },
    ...(validTz(p.tz) ? { tz: p.tz } : {}),
    ...(goodPct(p.good) ? { good: p.good } : {}),
  };
}

/* ---------------- ledger ---------------- */

/* The months with a ledger doc. Without an index yet, find them by listing. */
export async function monthsOf(env, store) {
  const known = await env.LEDGER.get(`months:${store}`, "json");
  if (Array.isArray(known)) return known;
  const out = [];
  let cursor;
  do {
    const page = await env.LEDGER.list({ prefix: `ledger:${store}:`, cursor });
    for (const k of page.keys) out.push(k.name.slice(`ledger:${store}:`.length));
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}

/* Days used to run 6am to 6am, so a slot from midnight to 6am on day D was
   really the early morning of D+1. Days now run midnight to midnight; a day
   without `mid` is still in the old layout. Moving those slots onto the next
   day (latest first, so the next day is already settled) is deterministic,
   so two reads racing each other write the same result. */
export function hourOf(k) { return Number(String(k).split(":")[0]); }
// Spread an older entry's whole-hour or quarter keys into 5-minute slots.
export function fiveMinute(e) {
  if (e.step === 5) return;
  const spread = (o) => {
    const out = {};
    for (const k of Object.keys(o || {})) {
      const m = /^(\d{1,2})(?::(\d\d))?$/.exec(k);
      if (!m) continue;
      const mins = m[2] == null ? [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]
        : Number(m[2]) % 15 ? [] : [0, 5, 10].map((x) => Number(m[2]) + x);
      for (const mm of mins) {
        const nk = `${m[1]}:${String(mm).padStart(2, "0")}`;
        if (!(nk in out)) out[nk] = o[k];
      }
    }
    return out;
  };
  e.hours = spread(e.hours);
  e.areas = spread(e.areas);
  e.segs = spread(e.segs);
  e.step = 5;
}
export function nextDate(date, n = 1) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export async function toMidnightDays(env, store, months, docs) {
  const where = {};
  docs.forEach((doc, i) => { for (const date of Object.keys(doc || {})) where[date] = i; });
  const dates = Object.keys(where).sort().reverse();
  if (dates.every((d) => docs[where[d]][d].mid)) return docs;
  const changed = new Set();
  const added = [];
  for (const date of dates) {
    const e = docs[where[date]][date];
    if (e.mid) continue;
    e.mid = 1;
    changed.add(where[date]);
    const early = Object.keys(e.hours || {}).filter((k) => hourOf(k) < 6);
    if (!early.length) continue;
    fiveMinute(e);
    const next = nextDate(date);
    if (!(next in where)) {
      const month = next.slice(0, 7);
      let i = months.indexOf(month);
      if (i < 0) { months.push(month); docs.push({}); i = docs.length - 1; added.push(month); }
      docs[i][next] = { step: 5, mid: 1, blocks: [], tasks: "", hours: {}, areas: {}, segs: {}, notes: {} };
      where[next] = i;
    }
    const t = docs[where[next]][next];
    fiveMinute(t);
    t.hours = t.hours || {}; t.areas = t.areas || {}; t.segs = t.segs || {}; t.notes = t.notes || {};
    for (const k of Object.keys(e.hours)) {
      if (hourOf(k) >= 6) continue;
      if (!(k in t.hours)) {
        t.hours[k] = e.hours[k];
        if (e.areas && e.areas[k]) t.areas[k] = e.areas[k];
        if (e.segs && e.segs[k]) {
          t.segs[k] = e.segs[k];
          if (e.notes && e.notes[e.segs[k]]) t.notes[e.segs[k]] = e.notes[e.segs[k]];
        }
      }
      delete e.hours[k];
      if (e.areas) delete e.areas[k];
      if (e.segs) delete e.segs[k];
    }
    changed.add(where[next]);
  }
  if (added.length) await env.LEDGER.put(`months:${store}`, JSON.stringify([...months].sort()));
  await Promise.all([...changed].map((i) => env.LEDGER.put(`ledger:${store}:${months[i]}`, JSON.stringify(docs[i]))));
  return docs;
}

/* Every stored day for a person, by calendar date, each in 5-minute slots. */
export async function readDays(env, user) {
  const months = await monthsOf(env, user.store);
  const read = await Promise.all(months.map((m) => env.LEDGER.get(`ledger:${user.store}:${m}`, "json")));
  const docs = await toMidnightDays(env, user.store, months.slice(), read.map((d) => d || {}));
  const days = {};
  docs.forEach((doc) => {
    for (const date of Object.keys(doc || {})) {
      const e = { ...(doc[date] || {}) };
      fiveMinute(e);
      days[date] = e;
    }
  });
  return days;
}

/* ---------------- task list ---------------- */

export function cleanReminders(v) {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_REMINDERS)
    .map((t) => ({
      id: str(t && t.id, 40),
      text: str(t && t.text, 500).trim(),
      due: /^\d{4}-\d{2}-\d{2}$/.test((t && t.due) || "") ? t.due : "",
      done: !!(t && t.done),
      doneAt: t && t.done ? str(t.doneAt, 40) : "",
      createdAt: str(t && t.createdAt, 40),
      group: str(t && t.group, 40),
      ...(t && t.pin ? { pin: true } : {}),
      ...(t && t.unpin ? { unpin: true } : {}),
    }))
    .filter((t) => t.id && t.text);
}

export function cleanGroups(v) {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_GROUPS)
    .map((g) => ({
      id: str(g && g.id, 40),
      name: str(g && g.name, 80),
      parent: str(g && g.parent, 40),
      collapsed: !!(g && g.collapsed),
      ...(g && /^#[0-9a-f]{6}$/i.test(g.color || "") ? { color: g.color } : {}),
    }))
    .filter((g) => g.id);
}

// A label removed from the menu keeps `deletedAt` and stays for this long so
// it can be undone; after that it's dropped the next time the list is saved.
export const LABEL_GRACE_MS = 3 * 60 * 60 * 1000;

export function cleanAreaList(v) {
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  const out = [];
  const now = Date.now();
  for (const a of v.slice(0, MAX_AREAS)) {
    const name = str(a && a.name, 60).trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    const at = typeof a.deletedAt === "string" ? Date.parse(a.deletedAt) : NaN;
    if (!isNaN(at) && now - at >= LABEL_GRACE_MS) continue;
    seen.add(name.toLowerCase());
    out.push({ name, uses: Math.max(0, Math.floor(Number(a.uses) || 0)), ...(!isNaN(at) ? { deletedAt: new Date(at).toISOString() } : {}) });
  }
  return out;
}

/* The page saves the whole list at once, from the copy it last read. Changes
   made elsewhere (the connector) are logged as ops on the stored list, each
   with the time it happened; when a page saves, every op newer than the copy
   it started from (`base`, the list's updatedAt when it read it) is replayed
   onto what it sent, so those changes survive. Kept for a week. */
const OPS_KEEP_MS = 7 * 864e5;
const OPS_MAX = 300;
const TASK_FIELDS = ["text", "due", "group", "done", "doneAt", "pin", "unpin"];
const GROUP_FIELDS = ["name", "parent", "color", "collapsed"];

export function applyOps(list, ops, base) {
  let n = 0;
  for (const o of ops || []) {
    if (base != null && !(o.at > base)) continue;
    n++;
    if (o.kind === "add") {
      if (o.item && !list.items.some((t) => t.id === o.item.id)) list.items.push({ ...o.item });
    } else if (o.kind === "update") {
      const t = list.items.find((x) => x.id === o.id);
      if (t) for (const f of TASK_FIELDS) if (o.fields && f in o.fields) t[f] = o.fields[f];
    } else if (o.kind === "delete") {
      list.items = list.items.filter((x) => x.id !== o.id);
    } else if (o.kind === "addGroup") {
      if (o.group && !list.groups.some((g) => g.id === o.group.id)) list.groups.push({ ...o.group });
    } else if (o.kind === "updateGroup") {
      const g = list.groups.find((x) => x.id === o.id);
      if (g) for (const f of GROUP_FIELDS) if (o.fields && f in o.fields) g[f] = o.fields[f];
    } else if (o.kind === "deleteGroup") {
      // The group and everything nested in it; its tasks go too, or up to General.
      const gone = new Set([o.id]);
      for (let grew = true; grew;) {
        grew = false;
        for (const g of list.groups) if (!gone.has(g.id) && gone.has(g.parent)) { gone.add(g.id); grew = true; }
      }
      list.groups = list.groups.filter((g) => !gone.has(g.id));
      if (o.keepTasks) for (const t of list.items) { if (gone.has(t.group)) t.group = ""; }
      else list.items = list.items.filter((t) => !gone.has(t.group));
    } else if (o.kind === "label") {
      // A label menu ("areas" for signal, "noiseAreas" for noise): add a use
      // (bringing a removed label back), take one away, rename, remove or restore.
      const menu = list[o.which];
      if (!Array.isArray(menu) || !o.name) continue;
      const low = String(o.name).toLowerCase();
      let a = menu.find((x) => x.name.toLowerCase() === low);
      if (o.remove) { if (a) a.deletedAt = o.at; continue; }
      if (!a) { if (o.rename) continue; a = { name: o.name, uses: 0 }; menu.push(a); }
      if (o.rename) {
        const clash = menu.find((x) => x !== a && x.name.toLowerCase() === o.rename.toLowerCase());
        if (clash) { clash.uses += a.uses; menu.splice(menu.indexOf(a), 1); a = clash; delete a.deletedAt; }
        else a.name = o.rename;
      }
      if (o.restore) delete a.deletedAt;
      if (o.delta) { a.uses = Math.max(0, (a.uses || 0) + o.delta); if (o.delta > 0) delete a.deletedAt; }
    }
  }
  return n;
}

export function keptOps(ops) {
  const since = new Date(Date.now() - OPS_KEEP_MS).toISOString();
  return (ops || []).filter((o) => o && o.at > since).slice(-OPS_MAX);
}

export async function readTaskList(env, store) {
  const doc = (await env.LEDGER.get(`tasks:${store}`, "json")) || null;
  return doc;
}

/* Make changes to a stored list from outside the page: apply them now and
   log them so a page saving an older copy replays them. */
export async function changeTaskList(env, store, newOps) {
  const doc = (await readTaskList(env, store)) || { items: [], groups: [], migrated: true, areas: [] };
  doc.items = Array.isArray(doc.items) ? doc.items : [];
  doc.groups = Array.isArray(doc.groups) ? doc.groups : [];
  let at = new Date().toISOString();
  if (doc.updatedAt && at <= doc.updatedAt) at = new Date(Date.parse(doc.updatedAt) + 1).toISOString();
  const stamped = newOps.map((o) => ({ ...o, at }));
  applyOps(doc, stamped, null);
  doc.items = cleanReminders(doc.items);
  doc.groups = cleanGroups(doc.groups);
  doc.areas = cleanAreaList(doc.areas);
  if (Array.isArray(doc.noiseAreas)) doc.noiseAreas = cleanAreaList(doc.noiseAreas);
  doc.ops = keptOps([...(doc.ops || []), ...stamped]);
  doc.updatedAt = at;
  await env.LEDGER.put(`tasks:${store}`, JSON.stringify(doc));
  return doc;
}

/* ---------------- days ---------------- */

/* Write whole stored days ({ "YYYY-MM-DD": entry in 5-minute slots }) from
   outside the page. An open page only saves the days it changed, so these
   stick unless that same day is being edited there right now. */
export async function writeDays(env, store, days) {
  const byMonth = new Map();
  for (const date of Object.keys(days)) {
    const m = date.slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(date);
  }
  const known = new Set(await monthsOf(env, store));
  const fresh = [...byMonth.keys()].filter((m) => !known.has(m));
  if (fresh.length) await env.LEDGER.put(`months:${store}`, JSON.stringify([...known, ...fresh].sort()));
  const stamp = new Date().toISOString();
  await Promise.all([...byMonth].map(async ([month, dates]) => {
    const name = `ledger:${store}:${month}`;
    const doc = (await env.LEDGER.get(name, "json")) || {};
    for (const date of dates) {
      const e = days[date];
      const hours = {}, areas = {}, segs = {}, notes = {};
      for (const k of Object.keys(e.hours || {})) {
        if (e.hours[k] !== "s" && e.hours[k] !== "n") continue;
        hours[k] = e.hours[k];
        const a = str(e.areas && e.areas[k], 60).trim();
        if (a) areas[k] = a;
        const sg = e.segs && e.segs[k];
        if (typeof sg === "string" && /^[a-z0-9]{1,12}$/.test(sg)) segs[k] = sg;
      }
      for (const id of new Set(Object.values(segs))) {
        const t = str(e.notes && e.notes[id], 200);
        if (t.trim()) notes[id] = t;
      }
      const was = doc[date] || {};
      doc[date] = { step: 5, mid: 1, blocks: was.blocks || [], tasks: was.tasks || "", hours, areas, segs, notes, updatedAt: stamp };
    }
    await env.LEDGER.put(name, JSON.stringify(doc));
  }));
}
