// The browser library end to end: real browsers as a person's devices, the real storage server with a real folder, and a
// stand-in Pocket ID. Chromium runs the ES module, WebKit (as on an iPad) the plain script.
// Needs `npx playwright install chromium webkit` once.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as playwright from "playwright";
import { PageAccess } from "../server/access.mjs";
import { createApp } from "../server/server.mjs";
import { FileStore } from "../server/store.mjs";
import { base, listen, startIdp } from "./idp.mjs";

const LIMIT = { timeout: 20000 };
const dist = (f) => fs.readFileSync(new URL(`../dist/${f}`, import.meta.url));
const page = (load) => `<!doctype html><title>An app</title>${load}`;
const until = async (f) => { for (const end = Date.now() + 10000; !(await f()); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(`waited 10 s for ${f}`); };
const SETUP = `
  window.session = kit.createSession({ key: "app.auth" });
  window.failed = null;
  window.ready = session.start().catch((e) => { failed = e.message; });`;

for (const [engine, style] of [["chromium", "module"], ["webkit", "script"]]) test(`${engine}, ${style}`, { timeout: 180000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kit-browser-")), idp = await startIdp(), requests = [];
  const quiet = { info() {}, warn() {}, error() {} };
  const open = async (o = {}) => { const store = new FileStore(dir, { notes: { types: ["text/plain", "audio/wav"] }, pages: { types: ["image/jpeg"] } }, { keepFree: 0, log: quiet, ...o }); await store.start(); return createApp({ access: new PageAccess({ issuer: idp.issuer, audience: "app" }), store, log: quiet }); };
  const real = await open();
  let files = real, config = 200;
  const site = await listen((req, res) => {
    const p = new URL(req.url, "http://x").pathname, send = (type, body) => { res.writeHead(200, { "Content-Type": type }).end(body); };
    if (p === "/files" || p.startsWith("/files/")) { res.on("close", () => requests.push(`${req.method} ${p} ${res.writableFinished ? res.statusCode : "cut"}`)); return files(req, res); }
    if (p === "/runtime-config.json") return config === 200 ? send("application/json", JSON.stringify({ oidcAuthority: idp.issuer, oidcClientId: "app", oidcRedirectUri: `${url}/` })) : res.writeHead(config).end();
    if (p === "/platform-kit.mjs" || p === "/platform-kit.js") return send("text/javascript", dist(p.slice(1)));
    if (p !== "/") return res.writeHead(404).end();
    send("text/html; charset=utf-8", page(style === "module" ? `<script type="module">import * as kit from "/platform-kit.mjs"; window.kit = kit; ${SETUP}</script>` : `<script src="/platform-kit.js"></script><script>window.kit = PlatformKit; ${SETUP}</script>`));
  });
  const url = base(site), browser = await playwright[engine].launch(), errors = [];
  t.after(async () => { await browser.close(); site.closeAllConnections(); site.close(); await idp.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const load = async (p) => { await p.goto(url); await p.waitForFunction(() => window.ready); await p.evaluate(() => ready); };
  // A browser of its own. notes: the app's collection; sync(): what a page does by itself after a change, done now
  async function device({ person, own = false } = {}) {
    const ctx = await browser.newContext(), p = await ctx.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    p.start = async () => {
      await load(p);
      await p.evaluate((own) => {
        window.seen = [];
        window.files = kit.createFiles({ session, name: "app", ...(own ? { schedule: () => { window.asked = (window.asked || 0) + 1; } } : {}) });
        window.notes = files.collection("notes");
        notes.onChange(() => seen.push("notes"));
        window.sync = async () => { do { await files.sync(); notes.changed(); await files.sync(); } while (files.state() === "wait"); return files.state(); };
        window.text = async (id) => { const x = await notes.get(id); return x && [await x.blob.text(), x.blob.type, x.meta]; };
        window.put = (id, s, meta) => notes.put(id, new Blob([s], { type: "text/plain" }), meta);
        window.ids = async () => (await notes.list()).map((x) => x.id).sort().join();
      }, own);
    };
    p.signIn = async () => { await p.evaluate(() => { session.signIn(); }); await p.waitForURL(`${url}/`); await p.waitForFunction(() => window.ready && session.signedIn()); await p.start(); };
    p.later = (ms = 0) => p.evaluate((x) => localStorage.setItem("app.auth", JSON.stringify({ ...JSON.parse(localStorage.getItem("app.auth")), exp: x })), ms); // the token has run out, as far as the page knows
    await p.start();
    if (person) { idp.person = person; await p.signIn(); }
    return p;
  }
  const data = () => fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".data")).length;
  const me = { sub: "me", name: "Zoë Müller", email: "zoe@example.test" };
  let a, b;

  await t.test("signing in: there and back, with nothing left in the address", LIMIT, async () => {
    a = await device();
    assert.deepEqual(await a.evaluate(() => [session.signedIn(), session.available(), session.person(), files.state()]), [false, true, null, "off"]);
    idp.person = me;
    await a.signIn();
    assert.equal(a.url(), `${url}/`);
    assert.deepEqual(await a.evaluate(() => [session.person(), session.claims().name, session.claims().email]), ["me", "Zoë Müller", "zoe@example.test"]);
    assert.equal(await a.evaluate(() => sessionStorage.length), 0);
  });

  await t.test("signing in: someone else's answer, or a no, doesn't sign in", LIMIT, async () => {
    const p = await device();
    for (const q of ["code=stolen&state=x", "error=access_denied&state=x"]) {
      await p.goto(`${url}/?${q}&keep=1`);
      await p.waitForFunction(() => window.ready); await p.evaluate(() => ready);
      assert.deepEqual(await p.evaluate(() => [session.signedIn(), failed, location.search]), [false, "sign-in: this isn't the answer to a sign-in started here", "?keep=1"]);
    }
    await load(p);
    idp.person = null;
    await p.evaluate(() => { session.signIn(); });
    await p.waitForFunction(() => window.failed);
    assert.deepEqual(await p.evaluate(() => [session.signedIn(), failed]), [false, "sign-in: The person said no"]);
    idp.person = me;
    await p.context().close();
  });

  await t.test("a file made on one device is on the other, byte for byte", LIMIT, async () => {
    await a.evaluate(() => put("one", "Größe ♭", { bar: 12 }));
    assert.deepEqual(await a.evaluate(() => text("one")), ["Größe ♭", "text/plain", { bar: 12 }], "here at once");
    await a.waitForFunction(() => files.state() === "ok"); // by itself
    b = await device({ person: me });
    await b.waitForFunction(() => seen.length); // by itself, and it says so
    assert.deepEqual(await b.evaluate(() => text("one")), ["Größe ♭", "text/plain", { bar: 12 }]);
    assert.equal(await b.evaluate(() => sync()), "ok");
  });

  await t.test("made again under the same name: the newest is everywhere", LIMIT, async () => {
    await b.evaluate(() => put("one", "second"));
    await b.evaluate(() => sync()); await a.evaluate(() => sync());
    assert.deepEqual(await a.evaluate(() => text("one")), ["second", "text/plain", null]);
    assert.equal(data(), 1);
  });

  await t.test("deleted on one device: gone from the server and the other, offline too", LIMIT, async () => {
    await a.evaluate(async () => { await put("two", "2"); await sync(); }); await b.evaluate(() => sync());
    assert.equal(await b.evaluate(() => ids()), "one,two");
    await a.context().setOffline(true);
    await a.evaluate(() => notes.remove("two"));
    assert.equal(await a.evaluate(() => sync()), "error");
    assert.equal(data(), 2);
    await a.start().catch(() => {}); // the page is closed meanwhile: opens only once online
    await a.context().setOffline(false);
    await a.start();
    await a.evaluate(() => sync()); await b.evaluate(() => sync());
    assert.deepEqual([await a.evaluate(() => ids()), await b.evaluate(() => ids()), data()], ["one", "one", 1]);
    await a.evaluate(async () => { await put("two", "again"); await sync(); }); await b.evaluate(() => sync());
    assert.deepEqual(await b.evaluate(() => text("two")), ["again", "text/plain", null], "and can be made again");
  });

  await t.test("a cleared browser and an emptied server get everything back", LIMIT, async () => {
    await b.evaluate(() => new Promise((ok) => { const r = indexedDB.deleteDatabase("app.notes"); r.onsuccess = r.onerror = ok; }));
    assert.equal(await b.evaluate(() => ids()), "");
    await b.evaluate(() => sync());
    assert.equal(await b.evaluate(() => ids()), "one,two");
    for (const f of fs.readdirSync(dir)) if (f !== ".tmp") fs.rmSync(path.join(dir, f), { recursive: true });
    await a.evaluate(() => sync());
    assert.equal(data(), 2);
    assert.equal(await a.evaluate(() => ids()), "one,two");
  });

  await t.test("someone else sees nothing; signed out, files stay on the device until someone signs in", LIMIT, async () => {
    const c = await device({ person: { sub: "else" } });
    await c.evaluate(() => sync());
    assert.equal(await c.evaluate(() => ids()), "");
    await c.context().close();
    const d = await device();
    await d.evaluate(async () => { await put("early", "e"); await files.sync(); });
    assert.deepEqual([await d.evaluate(() => files.state()), await d.evaluate(() => ids()), data()], ["off", "early", 2]);
    idp.person = { sub: "late" };
    await d.signIn();
    await d.waitForFunction(() => files.state() === "ok");
    assert.equal(data(), 3);
    await d.context().close();
    idp.person = me;
  });

  await t.test("a token that runs out is renewed once, however many ask", LIMIT, async () => {
    await a.later(); idp.asked.length = 0;
    const got = await a.evaluate(async () => (await Promise.all([1, 2, 3].map(() => session.fetch("/files")))).map((r) => r.status));
    assert.deepEqual([got, idp.asked], [[200, 200, 200], ["refresh_token"]]);
    // It looks fine to the page, but the server refuses it: renewed once, and the request goes again
    await a.evaluate(async () => { const x = JSON.parse(localStorage.getItem("app.auth")); localStorage.setItem("app.auth", JSON.stringify({ ...x, access: x.access.slice(0, -8) + "AAAAAAAA" })); });
    assert.equal(await a.evaluate(async () => (await session.fetch("/files")).status), 200);
    assert.equal(idp.asked.length, 2);
  });

  await t.test("a sign-in that can't be renewed now is kept; a refused one ends", LIMIT, async () => {
    await a.context().setOffline(true); await a.later();
    assert.deepEqual(await a.evaluate(async () => [await sync(), session.signedIn()]), ["error", true], "offline");
    await a.context().setOffline(false);
    for (idp.status of [503, 429, 404]) assert.deepEqual(await a.evaluate(async () => [await sync(), session.signedIn()]), ["error", true], `${idp.status}`);
    idp.status = 200;
    assert.deepEqual(await a.evaluate(async () => [await sync(), session.signedIn()]), ["ok", true]);
    config = 503; // the page opens, but its settings can't be read
    await a.start(); await a.later();
    assert.deepEqual(await a.evaluate(async () => [await sync(), session.signedIn(), session.available()]), ["error", true, true]);
    config = 200;
    assert.equal(await a.evaluate(() => sync()), "ok", "they're asked for again");
    await a.later(); idp.status = 400;
    const heard = a.evaluate(() => new Promise((ok) => session.onChange(() => ok(session.signedIn()))));
    assert.deepEqual(await a.evaluate(async () => [await sync(), session.signedIn(), session.person()]), ["off", false, "me"]);
    assert.equal(await heard, false);
    idp.status = 200;
    await a.signIn();
  });

  await t.test("signing out in one tab is known in the other; everywhere also tells Pocket ID", LIMIT, async () => {
    const two = await a.context().newPage();
    await load(two);
    const heard = two.evaluate(() => new Promise((ok) => session.onChange(() => ok(session.signedIn()))));
    await a.evaluate(() => session.signOut());
    assert.equal(await heard, false);
    await two.close();
    await a.signIn();
    await a.evaluate(() => { session.signOut({ everywhere: true }); });
    await until(() => idp.loggedOut);
    await a.waitForURL(`${url}/`); await a.waitForFunction(() => window.ready);
    assert.equal(idp.loggedOut.client_id, "app");
    assert.ok(idp.loggedOut.id_token_hint);
    assert.equal(await a.evaluate(() => session.signedIn()), false);
    await a.signIn();
  });

  await t.test("signed out while a renewal is on its way: stays signed out", LIMIT, async () => {
    await a.later();
    let go; idp.hold = new Promise((ok) => { go = ok; }); idp.asked.length = 0;
    const got = a.evaluate(() => session.token());
    await until(() => idp.asked.length);
    await a.evaluate(() => session.signOut());
    go(); idp.hold = null;
    assert.deepEqual([await got, await a.evaluate(() => session.signedIn())], [null, false]);
    await a.signIn();
  });

  await t.test("a long file goes in pieces, and goes on after the connection dropped", LIMIT, async () => {
    const big = () => a.evaluate(() => { const x = new Uint8Array(3 * 1024 * 1024); for (let i = 0; i < x.length; i++) x[i] = (i * 31 + (i >> 9)) % 251; return notes.put("big", new Blob([x], { type: "audio/wav" })); });
    let n = 0;
    files = (req, res) => (req.method === "PATCH" && ++n >= 4 ? req.destroy() : real(req, res)); // from the 4th on: Chromium repeats one that is cut by itself
    requests.length = 0;
    await big();
    assert.equal(await a.evaluate(() => files.sync().then(() => files.state())), "error");
    files = real;
    assert.equal(await a.evaluate(() => sync()), "ok");
    const sent = requests.filter((r) => r.startsWith("PATCH") && r.endsWith("200")).length;
    assert.equal(sent, 1 + 2 + 1 + 4, "asked, two pieces, cut; asked, the other four");
    await b.evaluate(() => sync());
    const sum = (p) => p.evaluate(async () => { const x = await (await notes.get("big")).blob.arrayBuffer(); return [x.byteLength, ...new Uint8Array(await crypto.subtle.digest("SHA-256", x))].join(); });
    assert.equal(await sum(b), await sum(a));
    await a.evaluate(async () => { await notes.remove("big"); await sync(); });
  });

  await t.test("a download doesn't undo what was made here meanwhile", LIMIT, async () => {
    await b.evaluate(async () => { await put("race", "theirs"); await sync(); });
    let go, asked = false; const wait = new Promise((ok) => { go = ok; });
    files = async (req, res) => { if (req.method === "GET" && req.url === "/files/notes/race") { asked = true; await wait; } return real(req, res); };
    const done = a.evaluate(() => { notes.changed(); return files.sync(); });
    await until(() => asked);
    await a.evaluate(() => put("race", "mine, newer"));
    go(); await done; files = real;
    assert.equal((await a.evaluate(() => text("race")))[0], "mine, newer");
    await a.evaluate(() => sync()); await b.evaluate(() => sync());
    assert.equal((await b.evaluate(() => text("race")))[0], "mine, newer");
  });

  await t.test("it says when the storage is full, and when this app keeps no files on a server", LIMIT, async () => {
    files = await open({ maxPerson: 1000 });
    await a.evaluate(() => put("large", "x".repeat(2000)));
    assert.equal(await a.evaluate(() => sync()), "full");
    assert.equal(await a.evaluate(() => ids()), "large,one,race,two", "kept here");
    files = (req, res) => res.writeHead(404).end();
    assert.equal(await a.evaluate(() => sync()), "off");
    files = real;
    assert.equal(await a.evaluate(() => sync()), "ok");
  });

  await t.test("what the server would refuse is refused at once", LIMIT, async () => {
    const bad = (f) => a.evaluate(`(async () => { try { ${f}; return null; } catch (e) { return e.name; } })()`);
    assert.equal(await bad(`await put("a/b", "x")`), "TypeError");
    assert.equal(await bad(`await notes.put("a", new Blob(["x"]))`), "TypeError");
    assert.equal(await bad(`await put("a", "x", { a: "é".repeat(2000) })`), "TypeError");
    assert.equal(await a.evaluate(() => ids()), "large,one,race,two");
  });

  await t.test("an app with its own list, its own store, and its own moment to sync (as violin's)", LIMIT, async () => {
    const p = await device({ person: me, own: true });
    assert.equal(await p.evaluate(() => { const n = asked; put("own", "o"); return n; }) > 0, true);
    await p.waitForFunction(async () => (await ids()).includes("own"));
    requests.length = 0;
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(requests, [], "it waits for the app");
    await p.evaluate(() => {
      window.mine = new Map([["7", { t: 7, blob: new Blob(["seven"], { type: "image/jpeg" }) }], ["8", { t: 8, blob: new Blob(["eight"], { type: "image/jpeg" }) }]]);
      window.list = ["7", "9"];
      window.pages = files.collection("pages", {
        wanted: (id) => list.includes(id),
        store: { list: () => [...mine].map(([id, x]) => ({ id: +id, t: x.t })), get: async (id) => mine.get(id), put: async (x, buf) => { mine.set(x.id, { t: x.t, blob: new Blob([buf], { type: x.type }) }); return true; }, del: async (id) => { mine.delete(id); } },
      });
    });
    await p.evaluate(() => sync());
    const there = async () => (await p.evaluate(async () => (await (await session.fetch("/files")).json()).files)).filter((x) => x.kind === "pages").map((x) => `${x.id}@${x.t}`).join();
    assert.equal(await there(), "7@7", "8 isn't on the app's list");
    await p.evaluate(() => { mine.delete("7"); list = []; pages.removed("7", 7); return sync(); });
    assert.equal(await there(), "");
    await p.context().close();
  });

  await t.test("after a failure it tries again by itself", LIMIT, async () => {
    const p = await device();
    await p.clock.install(); await p.start(); idp.person = me;
    await p.evaluate(() => { session.signIn(); }); await p.waitForURL(`${url}/`); await p.waitForFunction(() => window.ready && session.signedIn()); await p.start();
    files = (req, res) => res.writeHead(502).end();
    await p.evaluate(() => put("retry", "r"));
    await p.clock.runFor(2000);
    await p.waitForFunction(() => files.state() === "error");
    files = real;
    await p.clock.runFor(61000);
    await p.waitForFunction(() => files.state() === "ok");
    await p.context().close();
    await b.evaluate(() => sync());
    assert.equal((await b.evaluate(() => text("retry")))[0], "r");
  });

  assert.deepEqual(errors, []);
});
