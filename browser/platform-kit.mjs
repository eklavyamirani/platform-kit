// Sign-in and private files for a page on the platform. No framework, nothing to build. README.md says how to use it.

const DAY = 86400000;
const read = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const write = (key, v) => (v === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(v)));

// ---------- Sign-in: Pocket ID, authorization code with PKCE ----------

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const claimsOf = (jwt) => {
  try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))); } catch { return {}; }
};

// What the platform serves next to the page → { oidcAuthority, oidcClientId, oidcRedirectUri }, or null where there is no
// sign-in (GitHub Pages, a plain web server). Throws when that can't be told now
async function platformConfig() {
  const r = await fetch("runtime-config.json", { cache: "no-store" });
  if (r.status >= 500) throw new Error(`settings: ${r.status}`);
  const c = r.ok ? await r.json().catch(() => null) : null;
  return c && c.oidcAuthority && c.oidcClientId && c.oidcRedirectUri ? c : null;
}

// key: where this browser keeps the sign-in (localStorage). config: a function like platformConfig, for an app with its own
export function createSession({ key, config = platformConfig }) {
  let cfg, endpoints = null, renewing = null; // cfg: undefined until known
  const TRIP = `${key}.trip`, listeners = new Set(), tell = () => listeners.forEach((f) => f());

  const settings = async () => { if (cfg === undefined) cfg = await config(); return cfg; };
  async function discovery() {
    if (!endpoints) {
      const c = await settings();
      if (!c) throw new Error("no sign-in here");
      const r = await fetch(`${c.oidcAuthority}/.well-known/openid-configuration`);
      if (!r.ok) throw new Error(`sign-in service: ${r.status}`);
      endpoints = await r.json();
    }
    return endpoints;
  }
  async function ask(params) {
    const { token_endpoint } = await discovery();
    const r = await fetch(token_endpoint, { method: "POST", body: new URLSearchParams({ client_id: cfg.oidcClientId, ...params }) });
    if (!r.ok) throw Object.assign(new Error(`sign-in: ${r.status}`), { refused: r.status === 400 || r.status === 401 });
    return r.json();
  }
  const keep = (t, before) => write(key, { access: t.access_token, refresh: t.refresh_token || before?.refresh, id: t.id_token || before?.id, exp: claimsOf(t.access_token).exp || 0 });

  // To the sign-in page, and back to oidcRedirectUri, where start() takes over
  async function signIn() {
    const { authorization_endpoint } = await discovery(), verifier = random(32), state = random(16);
    sessionStorage.setItem(TRIP, JSON.stringify({ verifier, state }));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    location.href = `${authorization_endpoint}?${new URLSearchParams({ response_type: "code", client_id: cfg.oidcClientId, redirect_uri: cfg.oidcRedirectUri, scope: "openid profile email", code_challenge: challenge, code_challenge_method: "S256", state })}`;
  }
  async function back() {
    const q = new URLSearchParams(location.search), code = q.get("code"), state = q.get("state"), error = q.get("error");
    if (!state || !(code || error)) return;
    const trip = JSON.parse(sessionStorage.getItem(TRIP) || "{}"), why = q.get("error_description") || error;
    sessionStorage.removeItem(TRIP);
    for (const k of ["code", "state", "iss", "error", "error_description"]) q.delete(k);
    history.replaceState({}, "", location.pathname + (`${q}` && `?${q}`) + location.hash);
    if (trip.state !== state) throw new Error("sign-in: this isn't the answer to a sign-in started here");
    if (error) throw new Error(`sign-in: ${why}`);
    keep(await ask({ grant_type: "authorization_code", code, redirect_uri: cfg.oidcRedirectUri, code_verifier: trip.verifier }));
  }

  const signedIn = () => !!read(key)?.access;
  // everywhere: at the sign-in service too, which then sends the browser back to oidcRedirectUri
  async function signOut({ everywhere = false } = {}) {
    const last = person(), id = read(key)?.id;
    write(key, last && { last });
    tell();
    if (!everywhere) return;
    const { end_session_endpoint } = await discovery();
    location.href = `${end_session_endpoint}?${new URLSearchParams({ client_id: cfg.oidcClientId, post_logout_redirect_uri: cfg.oidcRedirectUri, ...(id ? { id_token_hint: id } : {}) })}`;
  }
  // Who is signed in, or was last. null: nobody ever was in this browser
  const person = () => { const a = read(key); return claimsOf(a?.access || "").sub || a?.last || null; };

  // An access token that hasn't run out, or null when signed out. refused: one a server didn't accept.
  // Only a refusal ends the sign-in: offline, or with the service down, this throws and a later call tries again
  async function token(refused) {
    const a = read(key);
    if (!a?.access) return null;
    if (a.access !== refused && a.exp - 30 > Date.now() / 1000) return a.access;
    if (!a.refresh) { signOut(); return null; }
    renewing ||= renew(a).finally(() => { renewing = null; });
    return renewing;
  }
  async function renew(a) {
    let t = null;
    try { t = await ask({ grant_type: "refresh_token", refresh_token: a.refresh }); } catch (e) { if (!e.refused) throw e; }
    const now = read(key);
    if (now?.refresh !== a.refresh) return now?.access || null; // signed out, or renewed in another tab, meanwhile
    if (t) keep(t, a); else signOut();
    return t && t.access_token;
  }

  addEventListener("storage", (e) => { if (e.key === key) tell(); }); // another tab signed in or out
  return {
    // Once, when the page opens → is someone signed in? Throws when coming back from the sign-in page went wrong
    async start() {
      try { await settings(); } catch (e) { if (new URLSearchParams(location.search).has("state")) throw e; } // offline: asked again when it's needed
      try { if (cfg) await back(); } finally { tell(); }
      return signedIn();
    },
    signIn, signOut, signedIn, person, token,
    available: () => !!cfg || signedIn(), // is there a sign-in here at all?
    claims: () => claimsOf(read(key)?.id || ""), // name, email, preferred_username, … to show
    // fetch with the access token; a refused one is renewed once
    async fetch(url, init = {}) {
      for (let refused; ; ) {
        const t = await token(refused);
        if (!t) throw new Error("signed out");
        const r = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${t}` } });
        if (r.status !== 401 || refused) return r;
        refused = t;
      }
    },
    onChange(f) { listeners.add(f); return () => listeners.delete(f); }, // someone signed in or out
  };
}

// ---------- Files on this device (IndexedDB) ----------

// Each write is one transaction that lets a newer version stand, so a download can't undo what was just saved here.
// Kept as bytes, not as a Blob: older Safari versions lose Blobs in IndexedDB
export function deviceStore(name) {
  let db = null;
  const open = () => (db ||= new Promise((ok, fail) => {
    const r = indexedDB.open(name, 1), gone = () => { db = null; };
    r.onupgradeneeded = () => { r.result.createObjectStore("info", { keyPath: "id" }); r.result.createObjectStore("data"); };
    r.onerror = () => { gone(); fail(r.error); };
    r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); gone(); }; r.result.onclose = gone; ok(r.result); };
  }));
  const run = async (mode, f) => {
    const d = await open();
    return new Promise((ok, fail) => {
      const t = d.transaction(["info", "data"], mode);
      let out;
      t.oncomplete = () => ok(out);
      t.onerror = t.onabort = () => fail(t.error || new Error("not saved"));
      f(t.objectStore("info"), t.objectStore("data"), (v) => { out = v; });
    });
  };
  return {
    list: () => run("readonly", (info, _, out) => { info.getAll().onsuccess = (e) => out(e.target.result); }),
    get: (id) => run("readonly", (info, data, out) => {
      info.get(id).onsuccess = (e) => { const x = e.target.result; if (x) data.get(id).onsuccess = (d) => out({ t: x.t, blob: new Blob([d.target.result], { type: x.type }), meta: x.meta }); else out(null); };
    }),
    put: ({ id, t, type, meta = null }, buf) => run("readwrite", (info, data, out) => {
      info.get(id).onsuccess = (e) => { const x = e.target.result, now = !x || x.t < t; if (now) { info.put({ id, t, type, bytes: buf.byteLength, meta }); data.put(buf, id); } out(now); };
    }),
    del: (id, t = Infinity) => run("readwrite", (info, data) => {
      info.get(id).onsuccess = (e) => { const x = e.target.result; if (x && x.t <= t) { info.delete(id); data.delete(id); } };
    }),
  };
}

// ---------- Files on the server and on every signed-in device ----------
// Each device keeps them all, so they open offline; the server (server/store.mjs) is where the devices meet.
//
// A file is deleted from a device only when the server says it was deleted, and from the server only when someone deleted
// it or the app no longer wants it. "It isn't there" never deletes anything: a cleared browser gets its files back, and an
// emptied server gets them again from the devices.

// What to do about one collection. local: [{ id, t }]; remote: [{ id, t, stored }]; deleted: [{ id, t }]; t = when it was made
// or deleted → what to forget here, download, upload, and drop from the server
export function plan({ local, remote, deleted, wanted = () => true, now }) {
  const index = (l) => new Map(l.map((x) => [String(x.id), x])), L = index(local), R = index(remote), D = index(deleted);
  const out = { forget: [], down: [], up: [], drop: [] };
  for (const [id, x] of L) {
    const r = R.get(id), d = D.get(id);
    if (d && d.t >= x.t) out.forget.push(d);
    else if (wanted(id) && (!r || r.t < x.t)) out.up.push(id);
  }
  for (const [id, r] of R) {
    const x = L.get(id);
    if (wanted(id)) { if (!x || x.t < r.t) out.down.push(r); }
    // A day's wait: the device that made it may have told the others that it's wanted after this one looked
    else if (r.stored < now - DAY) out.drop.push(id);
  }
  out.up.sort((a, b) => L.get(b).t - L.get(a).t); // newest first
  out.down.sort((a, b) => b.t - a.t);
  return out;
}

const EVERY = 60000; // with nothing changed here, look for other devices' files at most this often; after a failure, try again after this
// The proxy in front of the server allows a request one minute, so a long file goes in pieces, each quick enough from
// 70 kbit/s up. The first is empty: it asks how much an earlier try left there
const PIECE = 512 * 1024;
const ID = /^[A-Za-z0-9_-]{1,64}$/; // as in server/store.mjs
const header = (meta) => encodeURIComponent(JSON.stringify(meta));
class Refused extends Error { constructor(status) { super(`files: ${status}`); this.status = status; } }

// session: createSession()'s. name: a prefix for what this browser keeps. schedule: for an app that syncs something else
// first: called when a sync is due, and the app calls sync() when its own is done. Without it the files sync by themselves
export function createFiles({ session, name, url = "/files", schedule }) {
  const KEY = `${name}.files`; // deletions the server hasn't heard of yet: [{ kind, id, t, sub }]; sub: whose
  const gone = () => read(KEY) || [], keepGone = (l) => write(KEY, l.length ? l : null);
  const sameFile = (a, b) => a.kind === b.kind && a.id === b.id, same = (a, b) => sameFile(a, b) && a.sub === b.sub;
  const kinds = new Map(), listeners = new Set(), unsaved = new Set(); // unsaved: downloads this browser had no room for: not again until a reload
  let status = "wait", running = null, again = false, dirty = true, last = 0, timer;
  const state = () => (session.signedIn() ? status : "off");
  const set = (s) => { status = s; listeners.forEach((f) => f(state())); };
  const due = schedule || ((ms = 1000) => { clearTimeout(timer); timer = setTimeout(sync, ms); });
  const touched = () => { dirty = true; if (running) again = true; else if (status === "ok") set("wait"); due(); };

  async function ask(path, init) {
    const r = await session.fetch(url + path, init);
    if (!r.ok) throw new Refused(r.status);
    return r;
  }
  async function send(path, { t, blob, meta }) {
    const headers = { "Content-Type": blob.type, ...(meta ? { "X-File-Meta": header(meta) } : {}) };
    if (blob.size <= PIECE) { await ask(`${path}?t=${t}`, { method: "PUT", body: blob, headers }); return; }
    for (let have = 0, n = 0; ; n = PIECE) {
      const r = await (await ask(`${path}?t=${t}&size=${blob.size}&from=${have}`, { method: "PATCH", body: blob.slice(have, have + n), headers })).json();
      if (r.status === "ok") return;
      if (n && r.have <= have) throw new Refused("pieces lost"); // the next round starts from what is there
      have = r.have;
    }
  }

  // Brings this device and the server together → when done. While one runs, the same one
  const sync = () => (running ||= round().finally(() => {
    running = null;
    if (again) { again = false; due(); } else if (!schedule && (dirty || status === "error") && session.signedIn()) due(EVERY);
  }));
  async function round() {
    if (!session.signedIn() || (!dirty && Date.now() - last < EVERY)) return;
    dirty = false;
    const changed = new Set();
    let left = 0, full = false;
    // One file the server refuses doesn't hold up the others; a lost connection ends the round
    const each = async (list, f) => {
      for (const x of list) {
        try { await f(x); } catch (e) {
          if (!(e instanceof Refused)) throw e;
          if (e.status === 409 || e.status === 404) dirty = true; // changed meanwhile on another device: the next round sees it
          else { left++; if (e.status === 507 || e.status === 413) full = true; }
        }
      }
    };
    try {
      const r = await ask(""), now = Date.parse(r.headers.get("date")) || Date.now(); // the server's clock, as in `stored`
      let { files, deleted } = await r.json();
      set("busy");
      const sub = session.person();
      for (const x of gone().filter((y) => y.sub === sub)) {
        try { await ask(`/${x.kind}/${x.id}?t=${x.t}`, { method: "DELETE" }); files = files.filter((f) => !(sameFile(f, x) && f.t <= x.t)); }
        catch (e) { if (!(e instanceof Refused) || ![400, 404, 409].includes(e.status)) throw e; } // 409: made again since; 400, 404: nothing the server could have
        keepGone(gone().filter((y) => !(same(x, y) && y.t === x.t)));
      }
      for (const [kind, { store, wanted }] of kinds) {
        const of = (l) => l.filter((x) => x.kind === kind), p = plan({ local: await store.list(), remote: of(files), deleted: of(deleted), wanted, now });
        for (const x of p.forget) { await store.del(x.id, x.t); changed.add(kind); }
        await each(p.up, async (id) => {
          const x = await store.get(id);
          if (x) await send(`/${kind}/${id}`, x);
        });
        await each(p.down, async (x) => {
          const key = `${kind}/${x.id}/${x.t}`;
          if (unsaved.has(key)) return;
          const buf = await (await ask(`/${kind}/${x.id}`)).arrayBuffer();
          if (gone().some((y) => same({ ...x, sub }, y))) return; // deleted here while it was on its way
          if (await store.put(x, buf)) changed.add(kind); else unsaved.add(key);
        });
        await each(p.drop, (id) => ask(`/${kind}/${id}?t=${now}`, { method: "DELETE" }));
      }
      last = Date.now();
      set(full ? "full" : left ? "error" : again ? "wait" : "ok");
    } catch (e) {
      dirty = true;
      const none = e instanceof Refused && e.status === 404; // this app keeps no files on a server: they stay on the device
      set(none ? "off" : "error");
      if (!(e instanceof Refused)) console.warn("files not synced:", e.message);
    } finally {
      for (const kind of changed) kinds.get(kind).listeners.forEach((f) => f());
    }
  }

  session.onChange(() => { dirty = true; set("wait"); if (session.signedIn()) due(0); });
  if (!schedule) {
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") due(500); });
    addEventListener("online", () => due(500));
  }

  return {
    // store: an app's own place for them, like deviceStore's: list() → [{ id, t }], get(id) → { t, blob, meta },
    // put({ id, t, type, meta }, bytes) → saved?, del(id, t). wanted(id): is it still in the app's own lists?
    collection(kind, { store = deviceStore(`${name}.${kind}`), wanted = () => true } = {}) {
      const mine = { store, wanted, listeners: new Set() };
      kinds.set(kind, mine);
      due();
      const known = async (id) => (await store.list()).find((x) => String(x.id) === id);
      // For an app that writes to its own store: something was made here, or deleted (t: when it had been made)
      const changed = touched, removed = (id, t = 0) => {
        const sub = session.person();
        if (!sub) return null; // nobody ever signed in here: the server can't have it
        const x = { kind, id: String(id), t: Math.max(Date.now(), t + 1), sub }; // a clock set back doesn't undo it
        keepGone([...gone().filter((y) => !same(x, y)), x]);
        touched();
        return x.t;
      };
      return {
        changed, removed,
        list: () => store.list(), // [{ id, t, type, bytes, meta }]
        get: (id) => store.get(id), // { t, blob, meta }, or null
        // Saved here when this is done, uploaded when possible. The same id again replaces it
        async put(id, blob, meta = null) {
          if (!ID.test(id)) throw new TypeError(`"${id}" can't be a file's id: at most 64 letters, digits, - and _`);
          if (!blob.type) throw new TypeError("a file needs a type");
          if (meta && header(meta).length > 4096) throw new TypeError("too much in meta: at most 4 KB"); // as the server
          const before = Math.max((await known(id))?.t || 0, ...gone().filter((x) => sameFile(x, { kind, id })).map((x) => x.t));
          if (!(await store.put({ id, t: Math.max(Date.now(), before + 1), type: blob.type, meta }, await blob.arrayBuffer()))) throw new Error("not saved on this device");
          touched();
        },
        // Here, on the server and on the person's other devices. Noted first, so closing the page meanwhile doesn't undo it
        async remove(id) {
          const x = await known(id);
          await store.del(id, removed(id, x?.t) || undefined);
        },
        onChange(f) { mine.listeners.add(f); return () => mine.listeners.delete(f); }, // a file came from another device, or was deleted there
      };
    },
    sync, state,
    // "off": on this device only; "wait": signed in, not synced yet; "busy"; "ok": everywhere; "error": some are missing; "full"
    onState(f) { listeners.add(f); f(state()); return () => listeners.delete(f); },
  };
}
