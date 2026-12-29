// The storage server of an app on the platform: each person's private files, at <app>/files (store.mjs has the requests).
// Settings, all of them needed (the server doesn't start without):
//   OIDC_ISSUER        the platform's Pocket ID, as it writes itself in "iss"
//   OIDC_AUDIENCE      the app's own Pocket ID client, whose tokens may use the files
//   FILES_DIR          the volume they are kept on
//   FILES_COLLECTIONS  what the app keeps, as JSON: { "<collection>": { "types": ["audio/wav", …], "keepDays": 30 }, … }
//                      keepDays is optional: a file goes that many days after it was made, unless the person keeps it
// Optional: PORT (8080)
import http from "node:http";
import { AccessError, PageAccess } from "./access.mjs";
import { FileStore, serveFiles } from "./store.mjs";

const PATH = "/files";

export function settingsFromEnv(env = process.env) {
  const missing = ["OIDC_ISSUER", "OIDC_AUDIENCE", "FILES_DIR", "FILES_COLLECTIONS"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`not set: ${missing.join(", ")}`);
  let collections;
  try { collections = JSON.parse(env.FILES_COLLECTIONS); } catch { throw new Error("FILES_COLLECTIONS isn't JSON"); }
  return { issuer: env.OIDC_ISSUER, audience: env.OIDC_AUDIENCE, dir: env.FILES_DIR, collections, port: Number(env.PORT) || 8080 };
}

export function createApp({ access, store, log = console }) {
  const send = (res, status, body, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }); res.end(JSON.stringify(body)); };
  return async (req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    try {
      if (path === "/health") return send(res, 200, { status: "ok" });
      if (path !== PATH && !path.startsWith(`${PATH}/`)) return send(res, 404, { error: "not found" });
      let person;
      try {
        person = await access.verify(req.headers.authorization);
      } catch (e) {
        if (!(e instanceof AccessError)) { log.error?.("sign-ins can't be checked", e); return send(res, 503, { error: "sign-ins can't be checked now" }); }
        return send(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
      }
      await serveFiles(store, person, req, res);
    } catch (e) {
      if (e.code === "ERR_STREAM_PREMATURE_CLOSE" || e.code === "ECONNRESET") return res.destroy(); // the other side left
      log.error?.("request failed", e);
      if (!res.headersSent) send(res, 500, { error: "internal error" }); else res.destroy();
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const settings = settingsFromEnv(), store = new FileStore(settings.dir, settings.collections);
  await store.start();
  const purge = () => store.purge().catch((e) => console.error("purge failed", e));
  purge(); setInterval(purge, 3600000).unref();
  const server = http.createServer(createApp({ access: new PageAccess(settings), store }));
  server.listen(settings.port, () => console.log(`files: ${Object.keys(settings.collections).join(", ")} (port ${settings.port})`));
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => server.close(() => process.exit(0)));
}
