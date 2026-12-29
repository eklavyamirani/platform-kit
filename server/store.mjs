// A person's private files, in the app's collections (a "kind" in the requests):
//   GET    /files                      -> { files: [{ kind, id, t, type, bytes, stored, meta, kept?, until? }], deleted: [{ kind, id, t }] }
//   GET    /files/<kind>/<id>          -> the file
//   PUT    /files/<kind>/<id>?t=<ms>   the file as the body; t is when it was made; X-File-Meta: URI-encoded JSON
//   PATCH  /files/<kind>/<id>?t=<ms>&size=<bytes>&from=<offset>   one piece of a longer file, with PUT's headers
//                                      -> { status: "part", have } until all of it is here; an empty piece only asks
//   DELETE /files/<kind>/<id>?t=<ms>   t is when it was deleted
// In a collection with keepDays a file goes that many days after its t (until), unless the person keeps it (kept: true):
//   PUT    /files/<kind>/<id>/kept     keep it; DELETE: its days count again. PUT and PATCH above take &kept=1 for the same
// No record is made of a file that went this way: its days are over for every copy, so one that is uploaded later gets a 410.
// One version per id, and the newest t wins, so a repeated or late request changes nothing. A deletion is kept as a
// record of its own: a device deletes its copy only when it reads one, never because a file isn't here. So a lost
// or restored disk makes devices upload again, not delete.
//
// On disk: <dir>/<hash of iss and sub>/<kind>/<id>.json says what there is and names the data file next to it. It is
// replaced by a rename once the data is on disk, so a file is there completely or not at all. What has come of a file
// sent in pieces waits in <dir>/.tmp, so the upload goes on where a lost connection stopped it.
import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const MiB = 1024 * 1024, DAY = 86400000;
const KIND = /^[a-z][a-z0-9-]{0,31}$/, ID = /^[A-Za-z0-9_-]{1,64}$/; // no dots or slashes: both are parts of file names on disk
const TYPE = /^[a-z]+\/[a-z0-9.+-]+$/;
const KEEP_DELETIONS = 365 * DAY;
const MAX_PIECE = MiB; // held in memory

export class FileError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export class FileStore {
  // collections: { <kind>: { types: [<media type>, …], keepDays?: <days> } }
  constructor(dir, collections, { maxFile = 100 * MiB, maxPerson = 5 * 1024 * MiB, keepFree = 10 * 1024 * MiB, now = Date.now, log = console } = {}) {
    this.days = new Map(); // kind -> keepDays
    this.types = new Map(Object.entries(collections || {}).map(([kind, c]) => {
      if (!KIND.test(kind)) throw new Error(`collection "${kind}": a name is lower-case letters, digits and dashes, at most 32`);
      if (!Array.isArray(c?.types) || !c.types.length || !c.types.every((t) => TYPE.test(t))) throw new Error(`collection "${kind}": types must list media types, such as audio/wav`);
      if (c.keepDays !== undefined) {
        if (!Number.isInteger(c.keepDays) || c.keepDays < 1) throw new Error(`collection "${kind}": keepDays must be a whole number of days`);
        this.days.set(kind, c.keepDays);
      }
      return [kind, c.types];
    }));
    if (!this.types.size) throw new Error("no collections");
    Object.assign(this, { dir, maxFile, maxPerson, keepFree, now, log });
    this.locks = new Map(); // person -> the last change queued for them
    this.coming = new Map(); // person -> bytes of the uploads under way
  }

  // Left by uploads that never finished (.part: the nightly backup skips them). A day old, so another copy of this server (a rollout) isn't disturbed.
  async start() {
    const tmp = path.join(this.dir, ".tmp");
    await fs.mkdir(tmp, { recursive: true });
    for (const f of await fs.readdir(tmp)) {
      const p = path.join(tmp, f), st = await fs.stat(p).catch(() => null);
      if (st && st.mtimeMs < this.now() - DAY) await fs.rm(p, { force: true });
    }
  }

  // When a file's days are over, or null: it stays
  until(kind, { t, kept }) { return this.days.has(kind) && !kept ? t + this.days.get(kind) * DAY : null; }
  over(kind, x) { const u = this.until(kind, x); return u !== null && u <= this.now(); }
  // Takes the files whose days are over off the disk. Requests don't wait for it: to them, those files are gone already
  async purge() {
    let n = 0;
    for (const person of await fs.readdir(this.dir)) {
      if (!/^[0-9a-f]{64}$/.test(person)) continue;
      for (const kind of this.days.keys()) {
        const dir = path.join(this.dir, person, kind);
        for (const f of await this.names(dir)) {
          const file = path.join(dir, f), gone = (x) => x && !x.deleted && this.over(kind, x);
          if (!gone(await this.info(file))) continue;
          await this.inOrder(path.join(this.dir, person), async () => {
            const x = await this.info(file);
            if (!gone(x)) return;
            await fs.rm(path.join(dir, x.data), { force: true }); // first, so a stop in between leaves something the next purge finds
            await fs.rm(file, { force: true });
            n++;
          });
        }
      }
    }
    if (n) this.log.info?.(`${n} file(s) past their days removed`);
    return n;
  }

  person({ iss, sub }) {
    if (!iss || !sub) throw new FileError(401, "no person");
    return path.join(this.dir, createHash("sha256").update(JSON.stringify([iss, sub])).digest("hex"));
  }
  place(who, kind, id) {
    if (!this.types.has(kind) || !ID.test(id)) throw new FileError(404, "no such file");
    const person = this.person(who), dir = path.join(person, kind);
    return { kind, dir, info: path.join(dir, `${id}.json`), parts: `${path.basename(person)}.${kind}.${id}.` };
  }
  // Files that are coming in pieces: .tmp/<person>.<kind>.<id>.<t>.<size>.part, as long as what is here
  async parts(prefix) {
    const tmp = path.join(this.dir, ".tmp");
    return (await fs.readdir(tmp)).filter((f) => f.startsWith(prefix)).map((f) => path.join(tmp, f));
  }
  time(t) {
    const n = /^\d{1,16}$/.test(t || "") ? Number(t) : 0;
    // A clock set far ahead would win over everything made later
    if (!n || n > this.now() + DAY) throw new FileError(400, "t must be a time in ms, not in the future");
    return n;
  }

  async info(file) {
    let text;
    try { text = await fs.readFile(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
    try { return JSON.parse(text); } catch { this.log.error?.(`unreadable ${path.basename(file)}`); return null; }
  }
  async names(dir) {
    return (await fs.readdir(dir).catch((e) => { if (e.code === "ENOENT") return []; throw e; })).filter((f) => f.endsWith(".json"));
  }
  async all(who) {
    const out = [];
    for (const kind of this.types.keys()) {
      const dir = path.join(this.person(who), kind);
      for (const f of await this.names(dir)) {
        const x = await this.info(path.join(dir, f));
        if (x && (x.deleted || !this.over(kind, x))) out.push({ kind, id: f.slice(0, -5), ...x });
      }
    }
    return out;
  }
  async list(who) {
    const all = await this.all(who);
    return {
      files: all.filter((x) => !x.deleted).map(({ kind, id, t, type, bytes, stored, meta, kept }) => {
        const until = this.until(kind, { t, kept });
        return { kind, id, t, type, bytes, stored, meta, ...(kept ? { kept } : {}), ...(until ? { until } : {}) };
      }),
      deleted: all.filter((x) => x.deleted && x.t > this.now() - KEEP_DELETIONS).map(({ kind, id, t }) => ({ kind, id, t })),
    };
  }

  // One change at a time per person
  change(who, f) { return this.inOrder(this.person(who), f); }
  async inOrder(key, f) {
    const before = this.locks.get(key) || Promise.resolve();
    const mine = before.then(f, f);
    const quiet = mine.catch(() => {});
    this.locks.set(key, quiet);
    try { return await mine; } finally { if (this.locks.get(key) === quiet) this.locks.delete(key); }
  }
  async commit({ dir, info, parts }, value, was) {
    const tmp = path.join(this.dir, ".tmp", `${randomUUID()}.part`);
    const h = await fs.open(tmp, "wx", 0o600);
    try { await h.writeFile(JSON.stringify(value)); await h.sync(); } finally { await h.close(); }
    await fs.rename(tmp, info);
    if (was && was.data && was.data !== value.data) await fs.rm(path.join(dir, was.data), { force: true });
    for (const f of await this.parts(parts)) await fs.rm(f, { force: true });
  }
  // What's there already, when a change at time t is too late to count
  late(kind, was, t) {
    if (!was || was.t < t || (!was.deleted && this.over(kind, was))) return null;
    if (was.t === t && !was.deleted) return { status: "ok", t };
    throw new FileError(409, was.deleted ? "deleted" : "newer");
  }

  allowed(kind, type, bytes, t, kept) {
    if (!/^[\w/;=., "+-]{1,100}$/.test(type || "") || !this.types.get(kind).includes(type.split(";")[0].trim().toLowerCase())) throw new FileError(415, "not a type kept here");
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new FileError(411, "its length is needed");
    if (bytes > this.maxFile) throw new FileError(413, "file too large");
    if (this.over(kind, { t, kept })) throw new FileError(410, "its days are over");
  }
  // Runs f if there is room for the file, which counts as the person's meanwhile
  async room(who, { info, parts }, bytes, f) {
    const key = this.person(who);
    this.coming.set(key, (this.coming.get(key) || 0) + bytes); // before the first await, so uploads at the same time count each other
    try {
      let used = 0;
      for (const x of await this.all(who)) if (!x.deleted && this.place(who, x.kind, x.id).info !== info) used += x.bytes;
      for (const p of await this.parts(`${path.basename(key)}.`)) if (!path.basename(p).startsWith(parts)) used += (await fs.stat(p).catch(() => ({ size: 0 }))).size;
      if (used + this.coming.get(key) > this.maxPerson) throw new FileError(507, "your storage is full");
      const disk = await fs.statfs(this.dir);
      if (disk.bavail * disk.bsize - bytes < this.keepFree) throw new FileError(507, "the server's disk is full");
      return await f();
    } finally {
      const left = this.coming.get(key) - bytes;
      if (left > 0) this.coming.set(key, left); else this.coming.delete(key);
    }
  }
  // All of it is on disk at `from`: from here on it's the person's file. Inside change()
  async keep(at, id, from, { t, type, bytes, meta, kept }) {
    const was = await this.info(at.info), done = this.late(at.kind, was, t);
    if (done) return done;
    await fs.mkdir(at.dir, { recursive: true, mode: 0o700 });
    const data = `${id}.${t}.data`;
    await fs.rename(from, path.join(at.dir, data));
    await this.commit(at, { t, type, bytes, stored: this.now(), meta, data, ...(kept || was?.kept ? { kept: true } : {}) }, was);
    return { status: "ok", t };
  }

  async put(who, kind, id, { t: when, type, bytes, meta = null, kept = false }, body) {
    const at = this.place(who, kind, id), t = this.time(when);
    this.allowed(kind, type, bytes, t, kept);
    const known = this.late(kind, await this.info(at.info), t);
    if (known) return known;
    return this.room(who, at, bytes, async () => {
      const tmp = path.join(this.dir, ".tmp", `${randomUUID()}.part`);
      try {
        let n = 0;
        const count = new Transform({ transform(c, _, next) { n += c.length; next(n > bytes ? new FileError(400, "more than Content-Length") : null, c); } });
        await pipeline(body, count, createWriteStream(tmp, { flags: "wx", mode: 0o600, flush: true }));
        if (n !== bytes) throw new FileError(400, "less than Content-Length");
        return await this.change(who, () => this.keep(at, id, tmp, { t, type, bytes, meta, kept }));
      } finally { await fs.rm(tmp, { force: true }); }
    });
  }

  // A piece goes to its own place in the file, so one sent twice changes nothing. One that would leave a gap isn't written
  async piece(who, kind, id, { t: when, type, size, from, meta = null, kept = false }, body) {
    const at = this.place(who, kind, id), t = this.time(when);
    this.allowed(kind, type, size, t, kept);
    if (!Number.isSafeInteger(from) || from < 0) throw new FileError(400, "from must be a number of bytes");
    const known = this.late(kind, await this.info(at.info), t);
    if (known) return known;
    return this.room(who, at, size, async () => {
      const chunks = [];
      let n = 0;
      for await (const c of body) { n += c.length; if (n > MAX_PIECE) throw new FileError(413, "piece too large"); chunks.push(c); }
      if (from + n > size) throw new FileError(400, "more than size");
      return this.change(who, async () => {
        const done = this.late(kind, await this.info(at.info), t);
        if (done) return done;
        const part = path.join(this.dir, ".tmp", `${at.parts}${t}.${size}.part`), h = await fs.open(part, constants.O_RDWR | constants.O_CREAT, 0o600);
        let have;
        try {
          if (n && from <= (await h.stat()).size) { await h.write(Buffer.concat(chunks), 0, n, from); await h.sync(); }
          have = (await h.stat()).size;
        } finally { await h.close(); }
        return have < size ? { status: "part", have } : this.keep(at, id, part, { t, type, bytes: size, meta, kept });
      });
    });
  }

  // Also for a file that isn't here: a device may still hold a copy that it hasn't uploaded
  async del(who, kind, id, t) {
    const at = this.place(who, kind, id), time = this.time(t);
    return this.change(who, async () => {
      const was = await this.info(at.info);
      if (was && was.deleted) return { status: "ok", t: was.t };
      if (was && was.t > time) throw new FileError(409, "newer");
      await fs.mkdir(at.dir, { recursive: true, mode: 0o700 });
      await this.commit(at, { t: time, deleted: true }, was);
      return { status: "ok", t: time };
    });
  }

  async setKept(who, kind, id, kept) {
    const at = this.place(who, kind, id);
    if (!this.days.has(kind)) throw new FileError(404, "everything here is kept");
    return this.change(who, async () => {
      const was = await this.info(at.info);
      if (!was || was.deleted || this.over(kind, was)) throw new FileError(404, "no such file");
      const { kept: _, ...x } = was;
      if (!!was.kept !== kept) await this.commit(at, kept ? { ...x, kept } : x, was);
      return { status: "ok", ...(kept ? { kept } : { until: this.until(kind, x) }) };
    });
  }

  // → { info, stream }; the data file is opened first, so a change meanwhile can't mix two versions
  async get(who, kind, id) {
    const at = this.place(who, kind, id), info = await this.info(at.info);
    if (!info || info.deleted || this.over(kind, info)) throw new FileError(404, "no such file");
    const h = await fs.open(path.join(at.dir, info.data)).catch((e) => { if (e.code === "ENOENT") throw new FileError(404, "no such file"); throw e; });
    return { info, stream: h.createReadStream() };
  }
}

const readMeta = (header) => {
  if (!header) return null;
  try {
    const v = header.length <= 4096 ? JSON.parse(decodeURIComponent(header)) : null;
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {}
  throw new FileError(400, "X-File-Meta must be URI-encoded JSON, at most 4 KB");
};

// who: the verified { iss, sub } of the page's token (access.mjs)
export async function serveFiles(store, who, req, res) {
  const url = new URL(req.url, "http://x"), parts = url.pathname.split("/").slice(2), t = url.searchParams.get("t");
  const json = (status, v, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }); res.end(JSON.stringify(v)); };
  try {
    if (!parts.length || (parts.length === 1 && !parts[0])) return req.method === "GET" ? json(200, await store.list(who)) : json(405, { error: "method not allowed" }, { Allow: "GET" });
    const [kind, id, sub] = parts, kept = url.searchParams.get("kept") === "1";
    if (parts.length === 3 && sub === "kept") {
      if (req.method !== "PUT" && req.method !== "DELETE") return json(405, { error: "method not allowed" }, { Allow: "PUT, DELETE" });
      return json(200, await store.setKept(who, kind, id, req.method === "PUT"));
    }
    if (parts.length !== 2) throw new FileError(404, "no such file");
    if (req.method === "PUT") {
      return json(200, await store.put(who, kind, id, { t, type: req.headers["content-type"], bytes: Number(req.headers["content-length"]), meta: readMeta(req.headers["x-file-meta"]), kept }, req));
    }
    if (req.method === "PATCH") {
      if (Number(req.headers["content-length"]) > MAX_PIECE) throw new FileError(413, "piece too large"); // before reading any of it, so the answer arrives
      return json(200, await store.piece(who, kind, id, { t, type: req.headers["content-type"], size: Number(url.searchParams.get("size")), from: Number(url.searchParams.get("from")), meta: readMeta(req.headers["x-file-meta"]), kept }, req));
    }
    if (req.method === "DELETE") return json(200, await store.del(who, kind, id, t));
    if (req.method !== "GET") return json(405, { error: "method not allowed" }, { Allow: "GET, PUT, PATCH, DELETE" });
    const { info, stream } = await store.get(who, kind, id);
    res.writeHead(200, { "Content-Type": info.type, "Content-Length": info.bytes, "Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "private, no-store" });
    await pipeline(stream, res);
  } catch (e) {
    if (!(e instanceof FileError)) throw e;
    if (!res.headersSent) json(e.status, { error: e.message });
  }
}
