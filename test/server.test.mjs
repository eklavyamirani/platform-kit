// The storage server over HTTP: a real folder, with a stand-in Pocket ID. The collections are violin's, the first app to use it.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PageAccess } from "../server/access.mjs";
import { createApp, settingsFromEnv } from "../server/server.mjs";
import { FileStore } from "../server/store.mjs";
import { base, listen, startIdp } from "./idp.mjs";

const quiet = { info() {}, warn() {}, error() {} };
const COLLECTIONS = { takes: { types: ["audio/mp4", "audio/webm", "audio/ogg"] }, ear: { types: ["audio/wav"] } };
let idp, app, url, dir, kept, now = Date.UTC(2026, 11, 29, 12);
const start = async ({ collections = COLLECTIONS, ...o } = {}) => {
  kept = new FileStore(dir, collections, { keepFree: 0, now: () => now, log: quiet, ...o });
  await kept.start();
  return createApp({ access: new PageAccess({ issuer: idp.issuer, audience: "app" }), store: kept, log: quiet });
};
let handler;
test.before(async () => {
  idp = await startIdp();
  app = await listen((req, res) => handler(req, res));
  url = base(app);
});
test.after(() => { idp.close(); app.close(); });
test.beforeEach(async () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "kit-files-")); handler = await start(); });
test.afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const auth = async (sub = "user-1", o = {}) => ({ Authorization: `Bearer ${await idp.token({ sub, ...o })}` });
const call = async (method, p, { sub, body, type = "audio/mp4", headers = {}, token } = {}) =>
  fetch(url + p, { method, body, headers: { ...(token || (await auth(sub))), ...(body ? { "Content-Type": type } : {}), ...headers } });
const list = async (sub) => (await call("GET", "/files", { sub })).json();
const onDisk = () => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());
const T = 1798500000000, TAKE = `/files/takes/${T}`, audio = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));

test("a file comes back byte for byte, with its type, time and details", async () => {
  const meta = { note: "B♭4", cents: -3 };
  assert.equal((await call("PUT", `${TAKE}?t=${T}`, { body: audio, type: "audio/mp4; codecs=mp4a.40.2", headers: { "X-File-Meta": encodeURIComponent(JSON.stringify(meta)) } })).status, 200);
  assert.deepEqual(await list(), { files: [{ kind: "takes", id: String(T), t: T, type: "audio/mp4; codecs=mp4a.40.2", bytes: 5000, stored: now, meta }], deleted: [] });
  const r = await call("GET", TAKE);
  assert.equal(r.headers.get("content-type"), "audio/mp4; codecs=mp4a.40.2");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.match(r.headers.get("cache-control"), /no-store/);
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(audio));
});

test("only its owner reaches a file, and nobody without the page's own token", async () => {
  await call("PUT", `${TAKE}?t=${T}`, { body: audio });
  assert.deepEqual(await list("user-2"), { files: [], deleted: [] });
  assert.equal((await call("GET", TAKE, { sub: "user-2" })).status, 404);
  assert.equal((await call("DELETE", `${TAKE}?t=${now}`, { sub: "user-2" })).status, 200, "deletes in their own folder only");
  assert.equal((await list()).files.length, 1);
  const refused = { "no token": {}, "Claude's token": await auth("user-1", { aud: `${url}/mcp` }), "another app's": await auth("user-1", { aud: "other" }),
    "another issuer's": await auth("user-1", { iss: "https://elsewhere.example" }), expired: await auth("user-1", { exp: Math.floor(Date.now() / 1000) - 60 }), junk: { Authorization: "Bearer a.b.c" } };
  for (const [what, token] of Object.entries(refused)) for (const [m, p] of [["GET", "/files"], ["GET", TAKE], ["PUT", `${TAKE}?t=${T + 1}`], ["DELETE", `${TAKE}?t=${now}`]])
    assert.equal((await call(m, p, { token, body: m === "PUT" ? audio : undefined })).status, 401, `${what}: ${m} ${p}`);
  assert.equal((await list()).files.length, 1);
});

test("the newest version wins; late and repeated requests change nothing", async () => {
  const E = "/files/ear/69A", put = (t, b) => call("PUT", `${E}?t=${t}`, { body: b, type: "audio/wav" }), body = async () => Buffer.from(await (await call("GET", E)).arrayBuffer()).toString();
  assert.equal((await put(100, "one")).status, 200);
  assert.equal((await put(100, "ONE")).status, 200);
  assert.equal(await body(), "one", "the same version again is accepted and ignored");
  assert.equal((await put(200, "two")).status, 200);
  assert.equal((await put(150, "late")).status, 409);
  assert.equal(await body(), "two");
  assert.equal((await call("DELETE", `${E}?t=150`)).status, 409, "deleted before it was made again");
  assert.equal(await body(), "two");
  assert.equal(onDisk().filter((f) => f.endsWith(".data")).length, 1, "the old version is gone from the disk");
});

test("a deletion removes the data at once, is told to other devices, and outlives a late upload", async () => {
  await call("PUT", `${TAKE}?t=${T}`, { body: audio });
  assert.equal((await call("DELETE", `${TAKE}?t=${now}`)).status, 200);
  assert.equal((await call("GET", TAKE)).status, 404);
  assert.deepEqual(await list(), { files: [], deleted: [{ kind: "takes", id: String(T), t: now }] });
  assert.equal(onDisk().filter((f) => f.endsWith(".data")).length, 0);
  assert.equal((await call("PUT", `${TAKE}?t=${T}`, { body: audio })).status, 409, "another device's copy doesn't bring it back");
  assert.equal((await call("DELETE", `/files/takes/${T + 5}?t=${now}`)).status, 200, "also one the server never had");
  assert.equal((await list()).deleted.length, 2);
  now += 366 * 86400000;
  assert.deepEqual((await list()).deleted, [], "forgotten after a year");
  now -= 366 * 86400000;
});

test("a file made again after it was deleted is kept", async () => {
  await call("PUT", "/files/ear/69A?t=100", { body: "one", type: "audio/wav" });
  await call("DELETE", "/files/ear/69A?t=200");
  assert.equal((await call("PUT", "/files/ear/69A?t=300", { body: "two", type: "audio/wav" })).status, 200);
  assert.deepEqual((await list()).deleted, []);
  assert.equal((await list()).files[0].t, 300);
});

test("names, types, times and details that don't belong are refused, and nothing is written", async () => {
  for (const p of ["/files/takes/..%2f..%2fetc", "/files/takes/a.b", `/files/takes/${"x".repeat(65)}`, "/files/takes/%C3%A9", "/files/.tmp/69A", "/files/other/69A", "/files/__proto__/69A", "/files/constructor/1", "/files/ear/69A/x", "/files/ear/69A.json", "/files/ear/"]) {
    for (const m of ["GET", "PUT", "DELETE"]) assert.equal((await call(m, `${p}?t=5`, { body: m === "PUT" ? "x" : undefined, type: "audio/wav" })).status, 404, `${m} ${p}`);
  }
  assert.equal((await fetch(`${url}/filesystem`, { headers: await auth() })).status, 404);
  for (const type of ["text/html", "image/svg+xml", "audio/wav", ""]) assert.equal((await call("PUT", `${TAKE}?t=${T}`, { body: audio, type })).status, 415, type);
  for (const t of ["", "0", "-5", "abc", "1.5", String(now + 2 * 86400000)]) assert.equal((await call("PUT", `${TAKE}?t=${t}`, { body: audio })).status, 400, `t=${t}`);
  for (const m of ["nope", "%7B", encodeURIComponent("[1]"), encodeURIComponent(JSON.stringify({ a: "x".repeat(5000) }))]) assert.equal((await call("PUT", `${TAKE}?t=${T}`, { body: audio, headers: { "X-File-Meta": m } })).status, 400);
  assert.equal((await call("POST", TAKE, { body: audio })).status, 405);
  assert.equal((await call("POST", "/files", { body: audio })).status, 405);
  assert.deepEqual(onDisk(), []);
});

test("limits: one file, one person (uploads under way included), and the disk", async () => {
  handler = await start({ maxFile: 6000, maxPerson: 12000 });
  assert.equal((await call("PUT", `${TAKE}?t=${T}`, { body: Buffer.alloc(6001) })).status, 413);
  const both = await Promise.all([1, 2, 3].map((i) => call("PUT", `/files/takes/${T + i}?t=${T + i}`, { body: audio })));
  assert.ok(both.filter((r) => r.status === 200).length <= 2 && both.some((r) => r.status === 507), both.map((r) => r.status).join());
  assert.equal((await call("PUT", `${TAKE}?t=${T}`, { sub: "user-2", body: audio })).status, 200, "someone else still has room");
  for (const x of (await list()).files) await call("DELETE", `/files/takes/${x.id}?t=${now}`);
  assert.equal((await call("PUT", `/files/takes/${T + 9}?t=${T + 9}`, { body: audio })).status, 200, "deleting makes room, and nothing under way is still counted");
  handler = await start({ keepFree: Number.MAX_SAFE_INTEGER });
  assert.equal((await call("PUT", `/files/takes/${T + 10}?t=${T + 10}`, { body: audio })).status, 507);
  assert.equal(kept.coming.size, 0);
});

test("an upload that breaks off leaves nothing", async () => {
  const headers = { ...(await auth()), "Content-Type": "audio/mp4", "Content-Length": 5000 };
  await new Promise((done) => {
    const r = http.request(`${url}${TAKE}?t=${T}`, { method: "PUT", headers });
    r.on("error", () => {}).on("close", done);
    r.write(audio.subarray(0, 1000), () => setTimeout(() => r.destroy(), 100));
  });
  for (let i = 0; i < 50 && (kept.coming.size || onDisk().length); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(onDisk(), []);
  assert.equal(kept.coming.size, 0);
  assert.deepEqual(await list(), { files: [], deleted: [] });
  assert.equal((await call("PUT", `${TAKE}?t=${T}`, { body: audio })).status, 200, "and the next try works");
});

const piece = (from, to, { t = T, size = audio.length, body = audio.subarray(from, to), ...o } = {}) => call("PATCH", `${TAKE}?t=${t}&size=${size}&from=${from}`, { body, headers: { "Content-Type": "audio/mp4" }, ...o });
const said = async (r) => { const x = await r; return [x.status, await x.json()]; };

test("a file sent in pieces: goes on where it stopped, and is there only once it's complete", async () => {
  assert.deepEqual(await said(piece(0, 0)), [200, { status: "part", have: 0 }], "an empty piece asks how much is here");
  assert.deepEqual(await said(piece(0, 2000)), [200, { status: "part", have: 2000 }]);
  assert.deepEqual(await said(piece(0, 2000)), [200, { status: "part", have: 2000 }], "the same piece again");
  assert.deepEqual(await said(piece(3000, 4000)), [200, { status: "part", have: 2000 }], "a gap isn't written");
  assert.deepEqual(await list(), { files: [], deleted: [] });
  assert.equal((await call("GET", TAKE)).status, 404);
  handler = await start(); // the server restarts
  assert.deepEqual(await said(piece(0, 0)), [200, { status: "part", have: 2000 }]);
  assert.deepEqual(await said(piece(0, 0, { sub: "user-2" })), [200, { status: "part", have: 0 }], "someone else's upload is their own");
  assert.deepEqual(await said(piece(1500, 4000)), [200, { status: "part", have: 4000 }], "overlapping");
  assert.deepEqual(await said(piece(4000, 5000, { headers: { "Content-Type": "audio/mp4", "X-File-Meta": encodeURIComponent('{"a":1}') } })), [200, { status: "ok", t: T }]);
  assert.deepEqual(await said(piece(4000, 5000)), [200, { status: "ok", t: T }], "the last piece again, when its answer was lost");
  assert.deepEqual((await list()).files, [{ kind: "takes", id: String(T), t: T, type: "audio/mp4", bytes: 5000, stored: now, meta: { a: 1 } }]);
  assert.ok(Buffer.from(await (await call("GET", TAKE)).arrayBuffer()).equals(audio));
});

test("pieces: a deletion or a newer version takes away what had come", async () => {
  const left = () => onDisk().filter((f) => f.endsWith(".part"));
  await piece(0, 2000);
  assert.equal(left().length, 1);
  await call("DELETE", `${TAKE}?t=${now}`);
  assert.deepEqual(left(), []);
  assert.equal((await piece(2000, 4000)).status, 409);
  assert.deepEqual(left(), []);
  await call("PATCH", "/files/ear/69A?t=100&size=10&from=0", { body: "12345", type: "audio/wav" });
  await call("PUT", "/files/ear/69A?t=200", { body: "new", type: "audio/wav" });
  assert.deepEqual(left(), []);
  assert.equal((await call("PATCH", "/files/ear/69A?t=100&size=10&from=5", { body: "67890", type: "audio/wav" })).status, 409);
});

test("pieces: limits count the whole file, and what has come of others", async () => {
  handler = await start({ maxFile: 6000, maxPerson: 12000 });
  assert.equal((await piece(0, 0, { size: 6001 })).status, 413, "refused before any of it is sent");
  assert.equal((await piece(0, 10, { size: 5 })).status, 400);
  assert.equal((await piece(0, 10, { size: "" })).status, 411);
  assert.equal((await call("PATCH", `${TAKE}?t=${T}&size=5000&from=-1`, { body: "x" })).status, 400);
  assert.equal((await call("PATCH", "/files/takes/1.2?t=5&size=5&from=0", { body: "x" })).status, 404);
  assert.equal((await piece(0, 0, { headers: { "Content-Type": "text/html" } })).status, 415);
  assert.deepEqual(onDisk(), []);
  assert.equal((await piece(0, 0, { token: {} })).status, 401);
  await call("PUT", `/files/takes/${T + 1}?t=${T + 1}`, { body: audio });
  assert.equal((await piece(0, 4000)).status, 200);
  assert.equal((await call("PUT", `/files/takes/${T + 2}?t=${T + 2}`, { body: audio })).status, 507, "5000 stored, 4000 of another one here");
  assert.equal((await piece(4000, 5000)).status, 200, "its own pieces aren't counted twice");
  assert.equal(kept.coming.size, 0);
  handler = await start();
  assert.equal((await call("PATCH", `/files/takes/${T + 3}?t=${T + 3}&size=9000000&from=0`, { body: Buffer.alloc(1048577) })).status, 413, "one piece is at most 1 MiB");
});

// ---------- Files that go after some days ----------
const D = 86400000, NOW = now, RUN = `/files/runs/${NOW}`;
const daily = (o = {}) => start({ collections: { ...COLLECTIONS, runs: { types: ["audio/mp4"], keepDays: 30 } }, ...o });
const kept30 = async (sub) => (await list(sub)).files.map(({ id, kept, until }) => ({ id, kept, until }));

test("a file goes when its days are over, from every answer at once and from the disk with the next purge", async () => {
  handler = await daily();
  try {
    await call("PUT", `${RUN}?t=${NOW}`, { body: audio });
    await call("PUT", `${TAKE}?t=${T}`, { body: audio });
    assert.deepEqual(await kept30(), [{ id: String(T), kept: undefined, until: undefined }, { id: String(NOW), kept: undefined, until: NOW + 30 * D }], "only its own collection has days");
    now = NOW + 30 * D - 1;
    assert.equal(await kept.purge(), 0);
    assert.equal((await call("GET", RUN)).status, 200, "the last moment");
    now = NOW + 30 * D;
    assert.equal((await call("GET", RUN)).status, 404);
    assert.deepEqual((await list()).files.map((x) => x.id), [String(T)]);
    assert.deepEqual((await list()).deleted, [], "no record: every copy's days are over by themselves");
    assert.equal(onDisk().filter((f) => f.includes("runs")).length, 2, "still on the disk");
    assert.equal(await kept.purge(), 1);
    assert.deepEqual(onDisk().filter((f) => f.includes("runs")), []);
    assert.equal((await call("GET", TAKE)).status, 200);
    for (const [m, p] of [["PUT", `${RUN}?t=${NOW}`], ["PATCH", `${RUN}?t=${NOW}&size=5000&from=0`]]) assert.equal((await call(m, p, { body: audio })).status, 410, "a device's copy that comes later");
    assert.deepEqual(onDisk().filter((f) => f.includes("runs")), []);
  } finally { now = NOW; }
});

test("a kept file stays, and goes when it's no longer kept", async () => {
  handler = await daily();
  try {
    await call("PUT", `${RUN}?t=${NOW}`, { body: audio, headers: { "X-File-Meta": encodeURIComponent('{"a":1}') } });
    assert.deepEqual(await said(call("PUT", `${RUN}/kept`)), [200, { status: "ok", kept: true }]);
    assert.deepEqual(await said(call("PUT", `${RUN}/kept`)), [200, { status: "ok", kept: true }], "again");
    now = NOW + 400 * D;
    assert.equal(await kept.purge(), 0);
    handler = await daily(); // the server restarts
    assert.deepEqual((await list()).files, [{ kind: "runs", id: String(NOW), t: NOW, type: "audio/mp4", bytes: 5000, stored: NOW, meta: { a: 1 }, kept: true }]);
    assert.ok(Buffer.from(await (await call("GET", RUN)).arrayBuffer()).equals(audio));
    now = NOW + 5 * D;
    assert.deepEqual(await said(call("DELETE", `${RUN}/kept`)), [200, { status: "ok", until: NOW + 30 * D }]);
    assert.deepEqual(await kept30(), [{ id: String(NOW), kept: undefined, until: NOW + 30 * D }], "its days count from when it was made");
    await call("PUT", `${RUN}/kept`);
    now = NOW + 400 * D;
    await call("DELETE", `${RUN}/kept`);
    assert.deepEqual((await list()).files, [], "gone at once when they are over already");
    assert.equal(await kept.purge(), 1);
  } finally { now = NOW; }
});

test("a file can be uploaded as kept, also after its days, whole or in pieces", async () => {
  handler = await daily();
  try {
    await call("PUT", `${RUN}?t=${NOW}`, { body: audio });
    now = NOW + 31 * D; // over, and the purge hasn't come yet
    assert.equal((await call("PUT", `${RUN}?t=${NOW}&kept=1`, { body: audio })).status, 200);
    const id = NOW + 1, p = (from, to) => call("PATCH", `/files/runs/${id}?t=${id}&size=5000&from=${from}&kept=1`, { body: audio.subarray(from, to) });
    await p(0, 3000);
    assert.deepEqual(await said(p(3000, 5000)), [200, { status: "ok", t: id }]);
    assert.equal(await kept.purge(), 0);
    assert.deepEqual(await kept30(), [NOW, id].map((x) => ({ id: String(x), kept: true, until: undefined })));
    assert.ok(Buffer.from(await (await call("GET", RUN)).arrayBuffer()).equals(audio));
  } finally { now = NOW; }
});

test("keeping: only one's own file, only where files have days, and not one that was deleted", async () => {
  handler = await daily();
  await call("PUT", `${RUN}?t=${NOW}`, { body: audio });
  await call("PUT", `${TAKE}?t=${T}`, { body: audio });
  for (const m of ["PUT", "DELETE"]) {
    assert.equal((await call(m, `${RUN}/kept`, { sub: "user-2" })).status, 404);
    assert.equal((await call(m, `${RUN}/kept`, { token: {} })).status, 401);
    assert.equal((await call(m, `${TAKE}/kept`)).status, 404, "everything there is kept");
    assert.equal((await call(m, "/files/runs/5/kept")).status, 404);
    assert.equal((await call(m, "/files/runs/a.b/kept")).status, 404);
    assert.equal((await call(m, `${RUN}/other`)).status, 404);
  }
  for (const m of ["GET", "POST", "PATCH"]) assert.equal((await call(m, `${RUN}/kept`)).status, 405);
  assert.deepEqual(await kept30("user-2"), []);
  await call("PUT", `${RUN}/kept`);
  assert.equal((await call("DELETE", `${RUN}?t=${now}`)).status, 200, "a kept file can still be deleted");
  assert.equal((await call("PUT", `${RUN}/kept`)).status, 404);
  assert.deepEqual((await list()).deleted, [{ kind: "runs", id: String(NOW), t: now }]);
  assert.equal(await kept.purge(), 0, "the record of a deletion isn't a file");
});

test("files past their days don't take up a person's space, and keeping one meanwhile wins over the purge", async () => {
  handler = await daily({ maxPerson: 12000 });
  try {
    for (const i of [0, 1]) await call("PUT", `/files/runs/${NOW + i}?t=${NOW + i}`, { body: audio });
    now = NOW + 31 * D;
    assert.equal((await call("PUT", `/files/runs/${now}?t=${now}`, { body: audio })).status, 200);
    await Promise.all([kept.purge(), call("PUT", `${RUN}?t=${NOW}&kept=1`, { body: audio })]);
    await kept.purge();
    assert.deepEqual((await kept30()).map((x) => x.id), [String(NOW), String(now)]);
    assert.ok(Buffer.from(await (await call("GET", RUN)).arrayBuffer()).equals(audio));
  } finally { now = NOW; }
});

test("a file that is kept while the purge waits its turn stays", async () => {
  handler = await daily();
  try {
    await call("PUT", `${RUN}?t=${NOW}`, { body: audio });
    now = NOW + 31 * D;
    const who = { iss: idp.issuer, sub: "user-1" }, info = path.join(kept.person(who), "runs", `${NOW}.json`);
    let purged;
    await kept.change(who, async () => {
      purged = kept.purge(); // finds it, and waits for this change
      await new Promise((r) => setTimeout(r, 100));
      fs.writeFileSync(info, JSON.stringify({ ...JSON.parse(fs.readFileSync(info, "utf8")), kept: true }));
    });
    assert.equal(await purged, 0);
    assert.equal((await call("GET", RUN)).status, 200);
  } finally { now = NOW; }
});

test("many changes to one file at once end with the newest", async () => {
  await Promise.all(Array.from({ length: 12 }, (_, i) => call("PUT", `/files/ear/69A?t=${((i * 7) % 12) + 1}`, { body: `v${((i * 7) % 12) + 1}`, type: "audio/wav" })));
  assert.equal(await (await call("GET", "/files/ear/69A")).text(), "v12");
  assert.equal(onDisk().filter((f) => f.endsWith(".data")).length, 1);
});

test("start clears old unfinished uploads, not another server's", async () => {
  const old = path.join(dir, ".tmp", "a.part"), fresh = path.join(dir, ".tmp", "b.part");
  fs.writeFileSync(old, "x"); fs.writeFileSync(fresh, "x");
  fs.utimesSync(old, now / 1000 - 90000, now / 1000 - 90000); fs.utimesSync(fresh, now / 1000 - 60, now / 1000 - 60);
  await kept.start();
  assert.deepEqual(fs.readdirSync(path.join(dir, ".tmp")), ["b.part"]);
});

test("a volume that violin's own server wrote is read as it is", async () => {
  const mine = path.join(dir, createHash("sha256").update(JSON.stringify([idp.issuer, "user-1"])).digest("hex"));
  fs.mkdirSync(path.join(mine, "takes"), { recursive: true }); fs.mkdirSync(path.join(mine, "ear"));
  fs.writeFileSync(path.join(mine, "takes", `${T}.json`), JSON.stringify({ t: T, type: "audio/mp4", bytes: 5000, stored: 7, meta: null, data: `${T}.${T}.data` }));
  fs.writeFileSync(path.join(mine, "takes", `${T}.${T}.data`), audio);
  fs.writeFileSync(path.join(mine, "ear", "69A.json"), JSON.stringify({ t: now, deleted: true }));
  assert.deepEqual(await list(), { files: [{ kind: "takes", id: String(T), t: T, type: "audio/mp4", bytes: 5000, stored: 7, meta: null }], deleted: [{ kind: "ear", id: "69A", t: now }] });
  assert.ok(Buffer.from(await (await call("GET", TAKE)).arrayBuffer()).equals(audio));
});

test("a sign-in service that can't be reached is a 503, not a refusal", async () => {
  const token = await auth(), away = await startIdp(), lost = away.issuer;
  await away.close();
  handler = createApp({ access: new PageAccess({ issuer: lost, audience: "app" }), store: kept, log: quiet });
  assert.equal((await call("GET", "/files", { token })).status, 503);
  const half = await listen((req, res) => { res.writeHead(req.url === "/jwks" ? 500 : 200).end(JSON.stringify({ jwks_uri: `${base(half)}/jwks` })); });
  handler = createApp({ access: new PageAccess({ issuer: base(half), audience: "app" }), store: kept, log: quiet });
  assert.equal((await call("GET", "/files", { token })).status, 503, "its keys can't be read");
  assert.equal((await call("GET", "/files", { token: {} })).status, 401);
  half.close();
});

test("it doesn't start on settings that are missing or make no sense", () => {
  const env = { OIDC_ISSUER: "https://id.test", OIDC_AUDIENCE: "app", FILES_DIR: "/files", FILES_COLLECTIONS: JSON.stringify(COLLECTIONS) };
  assert.deepEqual(settingsFromEnv(env), { issuer: "https://id.test", audience: "app", dir: "/files", collections: COLLECTIONS, port: 8080 });
  for (const k of Object.keys(env)) assert.throws(() => settingsFromEnv({ ...env, [k]: "" }), new RegExp(k));
  assert.throws(() => settingsFromEnv({ ...env, FILES_COLLECTIONS: "takes" }), /isn't JSON/);
  for (const c of [{}, null, { ".tmp": { types: ["audio/wav"] } }, { "a/b": { types: ["audio/wav"] } }, { takes: {} }, { takes: { types: [] } }, { takes: { types: ["audio/*"] } }, { takes: { types: "audio/wav" } },
    ...[0, -1, 1.5, "30", null, NaN].map((keepDays) => ({ takes: { types: ["audio/wav"], keepDays } }))])
    assert.throws(() => new FileStore("/x", c), /collection/, JSON.stringify(c));
});
