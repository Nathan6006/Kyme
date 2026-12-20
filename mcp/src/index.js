/**
 * kyme connector: an MCP server so an AI chat (Claude on the web,
 * or any MCP client) can read your scored days and task list, and change
 * your tasks. It reads the same KV namespace as the app (`LEDGER`), through
 * shared/store.js, and signs people in with their app username and password
 * through OAuth 2.1 (`OAUTH_KV` holds clients, grants and tokens, hashed).
 *
 * Scopes: `read` (days, labels, notes, tasks, a friend's scored days) and
 * `write` (add, edit, complete and delete tasks). A token is tied to the
 * password version it was granted under, so changing your password cuts
 * every connection off.
 */

import { OAuthProvider, AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { z } from "zod";
import {
  getUser, getSocial, getPrefs, readDays, readTaskList, changeTaskList, checkLogin,
  nextDate, str,
} from "../../shared/store.js";
import { todayFor, daysBetween, viewSlots, tally, MINS } from "../../shared/days.js";
import { runSchedule } from "../../shared/notify.js";

/* ---------------- days ---------------- */

const QUIPS = [[90, "tuff as shit"], [80, "lowk mog"], [73, "good"], [67, "okay"],
  [60, "lock in"], [50, "fried"],
  [30, "useless"], [0, "chud"]];
const quip = (p) => (p == null ? "" : (QUIPS.find((q) => p >= q[0]) || [0, ""])[1]);
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO = /^\d{4}-\d{2}-\d{2}$/;

function longDate(d) {
  const t = new Date(`${d}T12:00:00Z`);
  return `${DOW[t.getUTCDay()]} ${MON[t.getUTCMonth()]} ${t.getUTCDate()}`;
}
function clock(h, m) {
  const hh = h % 12 || 12;
  return `${hh}${m ? ":" + String(m).padStart(2, "0") : ""}${h < 12 ? "a" : "p"}`;
}
const fmtH = (h) => `${Math.round(h * 10) / 10}h`;

function blocksOf(slots) {
  const out = [];
  for (let i = 0; i < slots.length; i++) {
    const x = slots[i];
    if (!x.v) continue;
    const last = out[out.length - 1];
    if (last && last.end === i && last.v === x.v && last.seg === x.seg && last.area === x.area) { last.end = i + 1; continue; }
    out.push({ v: x.v, seg: x.seg, area: x.area, note: x.note, from: i, end: i + 1, h: x.h, m: x.m });
  }
  return out.map((b) => {
    const e = slots[b.end] || { h: (slots[b.end - 1].h + (slots[b.end - 1].m === 55 ? 1 : 0)) % 24, m: (slots[b.end - 1].m + 5) % 60 };
    return { from: clock(b.h, b.m), to: clock(e.h, e.m), kind: b.v === "s" ? "signal" : "noise", minutes: (b.end - b.from) * 5, label: b.area, note: b.note };
  });
}
function dayLine(date, t, today) {
  const rel = date === today ? " (today)" : date === nextDate(today, -1) ? " (yesterday)" : "";
  if (t.p == null) return `${longDate(date)}${rel}: not scored`;
  return `${longDate(date)}${rel}: ${t.p}% signal (${fmtH(t.s)} signal, ${fmtH(t.n)} noise)`;
}

function summarize(days, prefs, endDate, n) {
  const dates = [];
  for (let i = n - 1; i >= 0; i--) dates.push(nextDate(endDate, -i));
  const rows = dates.map((d) => ({ d, slots: viewSlots(days, d, prefs) })).map((r) => ({ ...r, t: tally(r.slots) }));
  const scored = rows.filter((r) => r.t.p != null);
  const S = scored.reduce((a, r) => a + r.t.s, 0), N = scored.reduce((a, r) => a + r.t.n, 0);
  const avg = S + N ? Math.round((100 * S) / (S + N)) : null;
  const labels = { signal: {}, noise: {} };
  for (const r of scored) for (const x of r.slots) if (x.v) {
    const k = x.area || "(unlabeled)";
    const bucket = labels[x.v === "s" ? "signal" : "noise"];
    bucket[k] = (bucket[k] || 0) + 1 / 12;
  }
  const byHour = {};
  for (const r of scored) for (const x of r.slots) if (x.v) {
    byHour[x.h] = byHour[x.h] || { s: 0, c: 0 };
    byHour[x.h].c++; if (x.v === "s") byHour[x.h].s++;
  }
  return { rows, scored, S, N, avg, labels, byHour };
}
function streakOf(days, prefs, today) {
  let d = today, k = 0;
  if (tally(viewSlots(days, d, prefs)).p == null) d = nextDate(d, -1);
  while (tally(viewSlots(days, d, prefs)).p != null && k < 400) { k++; d = nextDate(d, -1); }
  return k;
}

/* ---------------- tasks ---------------- */

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function groupPath(groups, id) {
  const byId = Object.fromEntries(groups.map((g) => [g.id, g]));
  const names = [];
  let g = byId[id], guard = 0;
  while (g && guard++ < 20) { names.unshift(g.name || "Untitled"); g = byId[g.parent]; }
  return names.join(" › ");
}
function findGroup(groups, name) {
  const want = String(name || "").trim().toLowerCase();
  if (!want || want === "general" || want === "inbox") return { id: "" };
  const exact = groups.find((g) => groupPath(groups, g.id).toLowerCase() === want) ||
    groups.find((g) => (g.name || "").toLowerCase() === want);
  return exact || null;
}
function dueLabel(due, today) {
  if (!due) return "";
  const d = daysBetween(today, due);
  if (d < 0) return `due ${longDate(due)}, overdue by ${-d} day${d === -1 ? "" : "s"}`;
  if (d === 0) return "due today";
  if (d === 1) return "due tomorrow";
  return `due ${longDate(due)}`;
}
const pinnedNow = (t, today) => !t.done && (t.pin || (t.due && t.due <= nextDate(today, 1) && !t.unpin));
function taskLine(t, today) {
  const bits = [dueLabel(t.due, today), pinnedNow(t, today) ? "pinned" : "", t.done ? `done ${t.doneAt ? t.doneAt.slice(0, 10) : ""}`.trim() : ""].filter(Boolean);
  return `- [${t.done ? "x" : " "}] ${t.text}${bits.length ? ` (${bits.join(", ")})` : ""} [id: ${t.id}]`;
}

/* ---------------- the MCP server ---------------- */

const text = (s) => ({ content: [{ type: "text", text: s }] });
const fail = (s) => ({ content: [{ type: "text", text: s }], isError: true });

async function whoAmI() {
  const props = getMcpAuthContext()?.props || {};
  const user = await getUser(workerEnv, props.username);
  // A password change (pwv) ends every connection made before it.
  if (!user || (user.pwv || 0) !== (props.pwv || 0)) throw new Error("This connection was signed out (the password changed). Reconnect the kyme connector.");
  return user;
}

function createServer() {
  const server = new McpServer(
    { name: "kyme", version: "1.0.0" },
    {
      instructions:
        "kyme is a day tracker. The user scores their day in 5-minute blocks as signal (time well spent) or noise (wasted), optionally with a label and a note; a day's score is signal as a share of scored time (67%+ is a good day). They keep one running task list in groups, with optional due dates and pins, and can compare days with friends. Dates are YYYY-MM-DD in the user's own day, which may start at e.g. 5am rather than midnight; leave the date out for today. Task ids come from get_tasks.",
    },
  );
  const RO = { readOnlyHint: true, openWorldHint: false };

  server.registerTool("get_day", {
    title: "Get a day",
    description: "One day's scored blocks in order (time range, signal or noise, label, note) and its totals and score. Defaults to today.",
    inputSchema: z.object({ date: z.string().regex(ISO).optional().describe("YYYY-MM-DD; omit for today") }),
    annotations: RO,
  }, async ({ date }) => {
    const user = await whoAmI();
    const prefs = await getPrefs(workerEnv, user.username);
    const today = todayFor(prefs);
    const d = date || today;
    const slots = viewSlots(await readDays(workerEnv, user), d, prefs);
    const t = tally(slots);
    const lines = [dayLine(d, t, today) + (t.p != null ? ` — "${quip(t.p)}"` : ""), `Unscored: ${fmtH(t.total - t.s - t.n)} of a ${fmtH(t.total)} day (${clock(prefs.day.start, 0)} to ${clock(prefs.day.end, 0)}).`];
    const bl = blocksOf(slots);
    if (bl.length) {
      lines.push("", "Blocks:");
      for (const b of bl) lines.push(`- ${b.from}–${b.to} ${b.kind} (${b.minutes}m)${b.label ? ` · ${b.label}` : ""}${b.note ? ` — ${b.note}` : ""}`);
    }
    return text(lines.join("\n"));
  });

  server.registerTool("get_summary", {
    title: "Summarize days",
    description: "Scores over a stretch of days: each day's score, the average against the same stretch before it, hours by label for signal and for noise, best and worst days, the scoring streak, and which clock hours tend to go well.",
    inputSchema: z.object({
      days: z.number().int().min(1).max(120).optional().describe("How many days, ending on end_date. Default 7."),
      end_date: z.string().regex(ISO).optional().describe("Last day, YYYY-MM-DD; omit for today"),
    }),
    annotations: RO,
  }, async ({ days: n = 7, end_date }) => {
    const user = await whoAmI();
    const prefs = await getPrefs(workerEnv, user.username);
    const today = todayFor(prefs);
    const end = end_date || today;
    const all = await readDays(workerEnv, user);
    const cur = summarize(all, prefs, end, n);
    const prev = summarize(all, prefs, nextDate(end, -n), n);
    const lines = [`${n} days ending ${longDate(end)}: ${cur.avg == null ? "nothing scored" : `${cur.avg}% signal on average`} over ${cur.scored.length} scored day${cur.scored.length === 1 ? "" : "s"} (${fmtH(cur.S)} signal, ${fmtH(cur.N)} noise).`];
    if (cur.avg != null && prev.avg != null) lines.push(`The ${n} days before: ${prev.avg}% (${cur.avg - prev.avg >= 0 ? "+" : ""}${cur.avg - prev.avg} points now).`);
    lines.push(`Streak: ${streakOf(all, prefs, today)} day(s) in a row scored.`);
    lines.push("", "By day:", ...cur.rows.map((r) => "- " + dayLine(r.d, r.t, today)));
    if (cur.scored.length > 1) {
      const sorted = [...cur.scored].sort((a, b) => b.t.p - a.t.p);
      lines.push("", `Best: ${longDate(sorted[0].d)} (${sorted[0].t.p}%). Worst: ${longDate(sorted[sorted.length - 1].d)} (${sorted[sorted.length - 1].t.p}%).`);
    }
    for (const kind of ["signal", "noise"]) {
      const e = Object.entries(cur.labels[kind]).sort((a, b) => b[1] - a[1]);
      if (e.length) lines.push("", `${kind === "signal" ? "Signal" : "Noise"} by label:`, ...e.slice(0, 12).map(([k, v]) => `- ${k}: ${fmtH(v)}`));
    }
    const hrsList = Object.entries(cur.byHour).filter(([, v]) => v.c >= 12).map(([h, v]) => [Number(h), Math.round((100 * v.s) / v.c)]).sort((a, b) => b[1] - a[1]);
    if (hrsList.length >= 3) {
      const f = ([h, p]) => `${clock(h, 0)} ${p}%`;
      lines.push("", `Most reliable hours: ${hrsList.slice(0, 3).map(f).join(", ")}. Least: ${hrsList.slice(-3).reverse().map(f).join(", ")}.`);
    }
    return text(lines.join("\n"));
  });

  server.registerTool("compare_with_friend", {
    title: "Compare with a friend",
    description: "Your scores beside a friend's over recent days. A friend shares only their scored hours, labels and notes, never their tasks.",
    inputSchema: z.object({
      friend: z.string().optional().describe("Friend's username; omit for your first friend"),
      days: z.number().int().min(1).max(60).optional().describe("Default 7"),
    }),
    annotations: RO,
  }, async ({ friend, days: n = 7 }) => {
    const user = await whoAmI();
    const mine = await getSocial(workerEnv, user.username);
    if (!mine.friends.length) return fail("You have no friends added yet.");
    const name = (friend || mine.friends[0]).trim().toLowerCase();
    if (!mine.friends.includes(name)) return fail(`${name} isn't one of your friends. Friends: ${mine.friends.join(", ")}.`);
    const [them, theirs] = await Promise.all([getUser(workerEnv, name), getSocial(workerEnv, name)]);
    if (!them || !theirs.friends.includes(user.username)) return fail(`${name} isn't one of your friends.`);
    const prefs = await getPrefs(workerEnv, user.username);
    const today = todayFor(prefs);
    const [a, b] = await Promise.all([readDays(workerEnv, user), readDays(workerEnv, them)]);
    const sa = summarize(a, prefs, today, n), sb = summarize(b, prefs, today, n);
    const pc = (t) => (t.p == null ? "—" : `${t.p}%`);
    const lines = [`Last ${n} days — you: ${sa.avg == null ? "nothing scored" : sa.avg + "%"}, ${name}: ${sb.avg == null ? "nothing scored" : sb.avg + "%"}.`, "", `Day | you | ${name}`];
    sa.rows.forEach((r, i) => lines.push(`${longDate(r.d)} | ${pc(r.t)} | ${pc(sb.rows[i].t)}`));
    const top = (s) => Object.entries(s.labels.signal).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, v]) => `${k} ${fmtH(v)}`).join(", ");
    if (top(sa) || top(sb)) lines.push("", `Your signal went to: ${top(sa) || "—"}`, `${name}'s signal went to: ${top(sb) || "—"}`);
    return text(lines.join("\n"));
  });

  server.registerTool("get_tasks", {
    title: "Get tasks",
    description: "The task list by group, with due dates, pins and ids (use the ids to change tasks). Open tasks only unless include_done.",
    inputSchema: z.object({ include_done: z.boolean().optional().describe("Also list tasks done in the last 30 days") }),
    annotations: RO,
  }, async ({ include_done }) => {
    const user = await whoAmI();
    const prefs = await getPrefs(workerEnv, user.username);
    const today = todayFor(prefs);
    const list = (await readTaskList(workerEnv, user.store)) || { items: [], groups: [] };
    const items = (list.items || []).filter((t) => include_done || !t.done);
    const groups = list.groups || [];
    const order = [""];
    (function walk(parent, depth) {
      for (const g of groups.filter((x) => (x.parent || "") === parent)) { order.push(g.id); if (depth < 20) walk(g.id, depth + 1); }
    })("", 0);
    for (const g of groups) if (!order.includes(g.id)) order.push(g.id);
    const lines = [`${(list.items || []).filter((t) => !t.done).length} open tasks.`];
    const pinned = items.filter((t) => pinnedNow(t, today));
    if (pinned.length) lines.push("", "Pinned (starred, or due by tomorrow):", ...pinned.map((t) => taskLine(t, today)));
    for (const gid of order) {
      const here = items.filter((t) => t.group === gid || (gid === "" && t.group && !groups.some((g) => g.id === t.group)));
      if (!here.length) continue;
      lines.push("", `## ${gid ? groupPath(groups, gid) : "General"}`, ...here.map((t) => taskLine(t, today)));
    }
    const empty = groups.filter((g) => !items.some((t) => t.group === g.id)).map((g) => groupPath(groups, g.id));
    if (empty.length) lines.push("", `Groups with nothing open: ${empty.join("; ")}`);
    return text(lines.join("\n"));
  });

  const W = requireScopes("write");

  server.registerTool("add_task", {
    title: "Add a task",
    description: "Add a task to the list, in General or a named group, optionally with a due date and pinned.",
    inputSchema: z.object({
      text: z.string().min(1).max(500),
      group: z.string().optional().describe('Group name or path like "Chemistry › Lab"; omit for General'),
      create_group: z.boolean().optional().describe("Make a new top-level group if `group` doesn't exist"),
      due: z.string().regex(ISO).optional().describe("YYYY-MM-DD"),
      pinned: z.boolean().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scopeChallenge: W,
  }, async ({ text: t, group, create_group, due, pinned }) => {
    const user = await whoAmI();
    const list = (await readTaskList(workerEnv, user.store)) || { items: [], groups: [] };
    const ops = [];
    let gid = "";
    if (group) {
      const g = findGroup(list.groups || [], group);
      if (g) gid = g.id;
      else if (create_group) { gid = newId(); ops.push({ kind: "addGroup", group: { id: gid, name: str(group, 80).trim(), parent: "", collapsed: false } }); }
      else return fail(`No group called "${group}". Groups: ${(list.groups || []).map((x) => groupPath(list.groups, x.id)).join("; ") || "none"}. Pass create_group to make it.`);
    }
    const item = { id: newId(), text: t.trim(), due: due || "", done: false, doneAt: "", createdAt: new Date().toISOString(), group: gid, ...(pinned ? { pin: true } : {}) };
    ops.push({ kind: "add", item });
    const doc = await changeTaskList(workerEnv, user.store, ops);
    return text(`Added "${item.text}" to ${gid ? groupPath(doc.groups, gid) : "General"}${due ? `, ${dueLabel(due, todayFor(await getPrefs(workerEnv, user.username)))}` : ""}${pinned ? ", pinned" : ""}. [id: ${item.id}]`);
  });

  async function change(id, fields, verb) {
    const user = await whoAmI();
    const list = (await readTaskList(workerEnv, user.store)) || { items: [], groups: [] };
    const t = (list.items || []).find((x) => x.id === id);
    if (!t) return fail(`No task with id ${id}. Call get_tasks for ids.`);
    await changeTaskList(workerEnv, user.store, [fields === null ? { kind: "delete", id } : { kind: "update", id, fields }]);
    return text(`${verb} "${fields && fields.text ? fields.text : t.text}".`);
  }

  server.registerTool("complete_task", {
    title: "Complete a task",
    description: "Mark a task done, or not done again with done: false.",
    inputSchema: z.object({ id: z.string(), done: z.boolean().optional().describe("Default true") }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    scopeChallenge: W,
  }, async ({ id, done = true }) => change(id, { done, doneAt: done ? new Date().toISOString() : "" }, done ? "Completed" : "Reopened"));

  server.registerTool("update_task", {
    title: "Edit a task",
    description: "Change a task's text, due date (empty string clears it), group, or pin.",
    inputSchema: z.object({
      id: z.string(),
      text: z.string().min(1).max(500).optional(),
      due: z.union([z.string().regex(ISO), z.literal("")]).optional(),
      group: z.string().optional().describe('Group name or path; "General" for none'),
      pinned: z.boolean().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    scopeChallenge: W,
  }, async ({ id, text: t, due, group, pinned }) => {
    const fields = {};
    if (t != null) fields.text = t.trim();
    if (due != null) { fields.due = due; fields.unpin = false; }
    if (pinned != null) { fields.pin = pinned; fields.unpin = !pinned; }
    if (group != null) {
      const user = await whoAmI();
      const list = (await readTaskList(workerEnv, user.store)) || { groups: [] };
      const g = findGroup(list.groups || [], group);
      if (!g) return fail(`No group called "${group}".`);
      fields.group = g.id;
    }
    if (!Object.keys(fields).length) return fail("Nothing to change.");
    return change(id, fields, "Updated");
  });

  server.registerTool("delete_task", {
    title: "Delete a task",
    description: "Remove a task from the list for good. Prefer complete_task for finished work.",
    inputSchema: z.object({ id: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    scopeChallenge: W,
  }, async ({ id }) => change(id, null, "Deleted"));

  return server;
}

const mcpHandler = createMcpHandler(createServer);

/* ---------------- sign-in and consent ---------------- */

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const enc = new TextEncoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sign(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
const COOKIE = "stn_connect";
async function sessionFor(request, env) {
  const raw = (request.headers.get("cookie") || "").split(/;\s*/).find((p) => p.startsWith(COOKIE + "="));
  if (!raw) return null;
  const [body, sig] = raw.slice(COOKIE.length + 1).split(".");
  if (!body || !sig || sig !== (await sign(env.CONSENT_SECRET, body))) return null;
  let c; try { c = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))); } catch { return null; }
  if (!c || !(c.exp > Date.now())) return null;
  const user = await getUser(env, c.u);
  return user && (user.pwv || 0) === c.v ? user : null;
}
async function sessionCookie(env, user) {
  const body = b64url(enc.encode(JSON.stringify({ u: user.username, v: user.pwv || 0, exp: Date.now() + 15 * 60e3 })));
  return `${COOKIE}=${body}.${await sign(env.CONSENT_SECRET, body)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900`;
}

const SCOPE_TEXT = {
  read: "See your scored days (blocks, labels, notes), your task list, and your friends' scored days",
  write: "Add, edit, complete and delete tasks",
};

function page(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><link rel="icon" href="https://usekyme.pages.dev/favicon.svg" type="image/svg+xml"><title>${esc(title)}</title>
<style>
:root{--bg:#fcfcfb;--panel:#fff;--line:#e4e5e0;--ink:#191b1a;--ink2:#565b59;--ink3:#888d8a;--sig:#17876a;--bad:#c25540}
@media (prefers-color-scheme:dark){:root{--bg:#1a1a19;--panel:#222422;--line:#333633;--ink:#ecedeb;--ink2:#a6aba8;--ink3:#7c817e;--sig:#2aa37e;--bad:#ea7840}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;padding:24px}
main{width:100%;max-width:400px;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:28px}
.brand{margin-bottom:18px;line-height:0}.logo{height:26px;width:auto}.lg-tile{fill:#0A3029}.lg-ring{fill:none;stroke:#7BE6BF;stroke-linecap:round}.lg-dot{fill:#FF9A5E}.lg-word path{fill:none;stroke:#0A3029;stroke-linecap:round;stroke-linejoin:round}@media (prefers-color-scheme:dark){.lg-tile{fill:#16604F}.lg-word path{stroke:#FFF8ED}}h1{font-size:21px;line-height:1.25;margin:0 0 8px;letter-spacing:-.01em}
p{margin:0 0 16px;color:var(--ink2);font-size:14px}label.f{display:block;font-size:13px;font-weight:600;margin:12px 0 6px}
input[type=text],input[type=password]{width:100%;font:inherit;font-size:16px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--ink)}
input:focus{outline:2px solid var(--sig);outline-offset:1px}
.scope{display:flex;gap:10px;align-items:flex-start;padding:12px;border:1px solid var(--line);border-radius:10px;margin-bottom:8px;font-size:14px;cursor:pointer}
.scope input{margin-top:3px;accent-color:var(--sig)}
.row{display:flex;gap:8px;margin-top:20px}button{flex:1;font:inherit;font-weight:600;padding:11px;border-radius:10px;border:1px solid var(--line);background:none;color:var(--ink);cursor:pointer}
button.go{background:var(--ink);color:var(--bg);border-color:var(--ink)}.err{color:var(--bad);font-size:13.5px;margin:10px 0 0}.warn{color:var(--bad)}
</style></head><body><main><div class="brand"><svg class="logo" viewBox="0 0 560 155" role="img" aria-label="kyme"><path class="lg-tile" d="M34.2 1H110.0A33.2 33.2 0 0 1 143.2 34.2V110.0A33.2 33.2 0 0 1 110.0 143.2H34.2A33.2 33.2 0 0 1 1 110.0V34.2A33.2 33.2 0 0 1 34.2 1Z"/><g transform="translate(17.4952 17.4952) scale(0.91008)"><path class="lg-ring" d="M103.97312 58.46216 A44 44 0 0 1 19.06121 76.125M19.06121 43.875 A44 44 0 0 1 61.53784 16.02688" stroke-width="24"/><circle class="lg-dot" cx="91.1127" cy="28.8873" r="12"/></g><g class="lg-word" transform="translate(182 10)"><path d="M10 10V102M63 40L10 82M35 63L67 102M92 40C98 58 107 80 120 101M151 40Q140 76 122 106C111 126 102 137 84 131M178 102V40M178 69C178 50 189 38 205 38C220 38 228 48 228 66V102M228 68Q228 38 254 38C270 38 279 48 279 66V102" stroke-width="18"/><path d="M307 68H368C368 49 355 37 338 37C319 37 305 51 305 71C305 91 320 105 340 105Q354 105 364 96" stroke-width="16.2"/></g></svg></div>${inner}</main></body></html>`;
}
const html = (body, status = 200, headers = new Headers()) => {
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("x-frame-options", "DENY");
  headers.set("content-security-policy", "frame-ancestors 'none'");
  return new Response(body, { status, headers });
};

function loginPage(back, error) {
  return page("Sign in", `<h1>Sign in to connect</h1><p>Use your kyme username and password. Next you'll choose what the app may see and do.</p>
<form method="post" action="/login"><input type="hidden" name="back" value="${esc(back)}">
<label class="f" for="u">Username</label><input id="u" type="text" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus>
<label class="f" for="p">Password</label><input id="p" type="password" name="password" autocomplete="current-password" required>
${error ? `<div class="err">${esc(error)}</div>` : ""}
<div class="row"><button class="go">Continue</button></div></form>`);
}

function consentPage(details, handle, user) {
  const who = details.clientDomain ? `<b>${esc(details.clientName)}</b> (${esc(details.clientDomain)})` : `<b>${esc(details.clientName)}</b>`;
  const asked = new Set(details.scope);
  const scopes = ["read", "write"].map((s) => `<label class="scope"><input type="checkbox" name="scope" value="${s}"${s === "read" ? " checked onclick=\"return false\"" : asked.has(s) || !asked.size || asked.has("read") ? " checked" : ""}> <span>${esc(SCOPE_TEXT[s])}</span></label>`).join("");
  return page("Allow access", `<h1>Allow ${esc(details.clientName)} to use your kyme?</h1>
<p>Signed in as <b>${esc(user.username)}</b>. ${who} will get access, sent to <b>${esc(details.redirectHost)}</b>.${details.redirectIsLoopback ? ' <span class="warn">That is an app on this computer: continue only if you just started connecting from it.</span>' : ""}</p>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}">${scopes}
<input type="hidden" name="scope" value="offline_access">
<p style="margin-top:12px">You can cut this off any time by changing your password.</p>
<div class="row"><button name="decision" value="deny">Deny</button><button class="go" name="decision" value="approve">Allow</button></div></form>`);
}

const AuthHandler = {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/login" && request.method === "POST") {
        const form = await request.formData();
        const back = String(form.get("back") || "");
        if (!back.startsWith("/authorize?")) return html(page("Error", "<h1>Start again from your app.</h1>"), 400);
        const r = await checkLogin(env, form.get("username"), form.get("password"));
        if (r.error) return html(loginPage(back, r.error === "too_many_attempts" ? "Too many tries. Wait 15 minutes and try again." : "That username and password don't match."), 401);
        return new Response(null, { status: 303, headers: { location: back, "set-cookie": await sessionCookie(env, r.user) } });
      }
      if (url.pathname === "/authorize" && request.method === "GET") {
        const oauth = env.OAUTH_PROVIDER;
        const req = await oauth.parseAuthRequest(request);
        const user = await sessionFor(request, env);
        if (!user) return html(loginPage(url.pathname + url.search));
        const details = await oauth.describeConsent(req);
        const consent = await oauth.beginConsent(req);
        consent.headers.set("x-frame-options", "DENY");
        return html(consentPage(details, consent.handle, user), 200, consent.headers);
      }
      if (url.pathname === "/authorize" && request.method === "POST") {
        const oauth = env.OAUTH_PROVIDER;
        const form = await request.formData();
        const handle = String(form.get("handle") || "");
        const user = await sessionFor(request, env);
        if (!user || form.get("decision") !== "approve") {
          const denied = await oauth.denyConsent(request, handle);
          return new Response(null, { status: 302, headers: denied.headers });
        }
        const scope = [...new Set(["read", ...form.getAll("scope").map(String)])].filter((s) => ["read", "write", "offline_access"].includes(s));
        const approved = await oauth.approveConsent(request, handle, { scope });
        const { redirectTo } = await oauth.completeAuthorization({
          request: approved.request,
          userId: user.username,
          metadata: { label: user.username },
          scope: approved.request.scope,
          props: { username: user.username, pwv: user.pwv || 0 },
        });
        approved.headers.set("location", redirectTo);
        return new Response(null, { status: 302, headers: approved.headers });
      }
      if (url.pathname === "/") return html(page("kyme connector", `<h1>kyme connector</h1><p>Add <b>${esc(url.origin)}/mcp</b> as a custom connector in Claude (Settings › Connectors) to let it read your days and manage your tasks.</p>`));
      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
        return html(page("Error", `<h1>Couldn't connect</h1><p>${esc(message || "Start again from your app.")}</p>`), 400);
      }
      throw error;
    }
  },
};

/* Built on the first request: the resource is this Worker's own /mcp URL
   (MCP_RESOURCE overrides it), so no hostname has to live in the config. */
let provider = null;
export default {
  fetch(request, env, ctx) {
    provider ||= new OAuthProvider({
      apiRoute: "/mcp",
      apiHandler: { fetch: (req, e, c) => mcpHandler(req, e, c) },
      defaultHandler: AuthHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: ["read", "write", "offline_access"],
      requiredScopes: ["read"],
      resourceMetadata: { resource: env.MCP_RESOURCE || `${new URL(request.url).origin}/mcp` },
      clientIdMetadataDocumentEnabled: true,
      refreshTokenIdleTTL: 60 * 86400,
    });
    return provider.fetch(request, env, ctx);
  },
  // Every 15 minutes: kyme's timed notifications (shared/notify.js).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSchedule(env, event.scheduledTime).then((r) => console.log("schedule", JSON.stringify(r))));
  },
};
