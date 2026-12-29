# platform-kit

Sign-in and private file storage for apps on the platform (`eklavyamirani/app-platform`):

- **`browser/platform-kit.mjs`**: a library for the app's page. It signs people in with Pocket ID, keeps files on the device, and copies them to the server and the person's other devices. No framework, nothing to build in the app.
- **`server/`**: the storage server. Each person reaches only their own files.

Both come from [violin-practice-system](https://github.com/eklavyamirani/violin-practice-system), where they have been in use. Violin's recordings are kept by this server since 2026-12-29. **No app's page uses this library yet**: violin's still has its own code.

## In a page

`npm run build` writes `dist/`. Copy one of the two files into the app: `platform-kit.mjs` (an ES module), or `platform-kit.js` for plain `<script>` tags, which has the same functions on `PlatformKit`. The first line says which version it is.

```js
import { createSession, createFiles } from "./platform-kit.mjs";

const session = createSession({ key: "my-app.auth" }); // where this browser keeps the sign-in
await session.start();                                 // once, when the page opens; throws if a sign-in went wrong
button.onclick = () => (session.signedIn() ? session.signOut() : session.signIn());

const files = createFiles({ session, name: "my-app" });
const takes = files.collection("takes");
await takes.put(id, blob, { title });  // saved here when this is done, uploaded when possible
await takes.get(id);                   // { t, blob, meta } or null; works offline
await takes.list();                    // [{ id, t, type, bytes, meta }]
await takes.remove(id);                // here, on the server and on the other devices
takes.onChange(showList);              // a file came from another device, or was deleted there
files.onState(showState);              // off, wait, busy, ok, error, full
```

- `session.fetch(url, init)` is `fetch` with the person's access token, for the app's other requests.
- The sign-in settings come from the platform's `runtime-config.json`. Without it (GitHub Pages, a local web server) there is no sign-in and files stay on the device.
- Only a refusal by Pocket ID signs someone out. Offline, or with Pocket ID down, the sign-in is kept and tried again.
- `signOut({ everywhere: true })` also signs out of Pocket ID.
- An id is at most 64 letters, digits, `-` and `_`. The same id again replaces the file, and the newest version wins on every device.
- An app with its own place for the files, its own list of what to keep, or its own sync passes `store`, `wanted` or `schedule`: see the comments in `createFiles`.

## The server

It needs all of these, and doesn't start without them:

| Setting | |
| --- | --- |
| `OIDC_ISSUER` | the platform's Pocket ID |
| `OIDC_AUDIENCE` | the app's own Pocket ID client; other apps' tokens are refused |
| `FILES_DIR` | the volume the files are kept on |
| `FILES_COLLECTIONS` | what the app keeps: `{ "takes": { "types": ["audio/mp4"] }, "runs": { "types": ["audio/mp4"], "keepDays": 30 } }` |

`keepDays` is optional. A file in such a collection goes that many days after it was made, unless the person keeps it: `PUT /files/<collection>/<id>/kept`, and `DELETE` lets its days count again. The browser library doesn't use this yet.

Limits: 100 MiB a file, 5 GiB a person, and no uploads while the disk has less than 10 GiB free. Its image is `ghcr.io/eklavyamirani/platform-kit-files`, tagged by commit; on the platform an app gets it with a component `kind: files`, which fills in these settings. Run one copy per volume: a person's changes are put in order in memory. `server/store.mjs` lists the requests and says how files lie on the disk.

## Limits to know about

- Files made while signed out go to the next person who signs in on that browser, and so does everything already on the device. Don't use it as it is where people share a browser.
- Each device keeps every file of the collections its page uses.
- Files made in one tab show up in another tab of the same browser when that one lists them again; there is no event for it.

## Working on it

```sh
npm ci
npx playwright install chromium webkit
npm test
```

`npm test` runs the real server with a real folder, and the library in Chromium (as a module) and WebKit (as a plain script), against a stand-in Pocket ID (`test/idp.mjs`). For a new version, raise it in `package.json`; each app takes it with a pull request of its own.

This repository is public: no keys, addresses or people's data in it, also not in tests.
