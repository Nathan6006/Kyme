/**
 * Friends and pokes, shared by the app API and the Claude connector so both
 * follow the same rules. Friends are mutual: a request sits in the other
 * person's `incoming` until they accept.
 */

import { str, getUser, getSocial } from "./store.js";
import { notifyRequest, notifyPoke } from "./notify.js";

const MAX_FRIENDS = 200;
export const FRIEND_ACTIONS = ["request", "accept", "decline", "cancel", "remove"];

const without = (list, name) => (list || []).filter((n) => n !== name);
const withName = (list, name) => ((list || []).includes(name) ? list : [...(list || []), name].slice(0, MAX_FRIENDS));
const putSocial = (env, name, s) => env.LEDGER.put(`social:${name}`, JSON.stringify(s));

/* Returns { mine } (your social record after the change) or { error, status }.
   `later` runs the friend-request notification after the response. */
export async function friendAction(env, me, action, username, later = (p) => p) {
  const name = str(username, 40).trim().toLowerCase();
  if (name === me) return { error: "thats_you", status: 400 };
  if (!(await getUser(env, name))) return { error: "no_such_user", status: 404 };
  const [mine, them] = await Promise.all([getSocial(env, me), getSocial(env, name)]);

  const link = () => {
    mine.friends = withName(mine.friends, name);
    them.friends = withName(them.friends, me);
    mine.incoming = without(mine.incoming, name);
    mine.outgoing = without(mine.outgoing, name);
    them.incoming = without(them.incoming, me);
    them.outgoing = without(them.outgoing, me);
  };

  if (action === "request") {
    if (mine.friends.includes(name)) return { mine };
    // They already asked you: asking back is the same as accepting.
    if (mine.incoming.includes(name)) link();
    else {
      const fresh = !them.incoming.includes(me);
      mine.outgoing = withName(mine.outgoing, name);
      them.incoming = withName(them.incoming, me);
      if (fresh) later(notifyRequest(env, name, me).catch(() => 0));
    }
  } else if (action === "accept") {
    if (!mine.incoming.includes(name)) return { error: "no_request", status: 400 };
    link();
  } else if (action === "decline") {
    mine.incoming = without(mine.incoming, name);
    them.outgoing = without(them.outgoing, me);
  } else if (action === "cancel") {
    mine.outgoing = without(mine.outgoing, name);
    them.incoming = without(them.incoming, me);
  } else if (action === "remove") {
    mine.friends = without(mine.friends, name);
    them.friends = without(them.friends, me);
  } else {
    return { error: "bad_action", status: 400 };
  }
  await Promise.all([putSocial(env, me, mine), putSocial(env, name, them)]);
  return { mine };
}

/* Poke a friend: at most once every 30 minutes per friend. Returns
   { sent, quiet } or { error, status }. */
export async function pokeFriend(env, me, username) {
  const name = str(username, 40).trim().toLowerCase();
  const social = await getSocial(env, me);
  if (!social.friends.includes(name)) return { error: "not_friends", status: 403 };
  const key = `poked:${me}:${name}`;
  if (await env.LEDGER.get(key)) return { error: "too_soon", status: 429 };
  const r = await notifyPoke(env, name, me);
  if (r.sent) await env.LEDGER.put(key, "1", { expirationTtl: 1800 });
  return r;
}
