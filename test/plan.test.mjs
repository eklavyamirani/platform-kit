// Which files go where (plan() in browser/platform-kit.mjs), without a browser or a server.
import test from "node:test";
import assert from "node:assert/strict";
import { plan } from "../browser/platform-kit.mjs";

const DAY = 86400000, now = 100 * DAY;
const is = (name, o, want) => test(name, () => {
  const p = plan({ local: [], remote: [], deleted: [], now, ...o });
  assert.deepEqual({ ...p, down: p.down.map((x) => x.id), forget: p.forget.map((x) => x.id) }, { forget: [], down: [], up: [], drop: [], ...want });
});

is("nothing anywhere", {}, {});
is("new here: upload, newest first", { local: [{ id: 1, t: 1 }, { id: 3, t: 3 }, { id: 2, t: 2 }] }, { up: ["3", "2", "1"] });
is("new there: download, newest first", { remote: [{ id: "1", t: 1, stored: now }, { id: "2", t: 2, stored: now }] }, { down: ["2", "1"] });
is("on both: nothing", { local: [{ id: 1, t: 1 }], remote: [{ id: "1", t: 1, stored: 0 }] }, {});
is("made again here", { local: [{ id: "a", t: 9 }], remote: [{ id: "a", t: 5, stored: now }] }, { up: ["a"] });
is("made again there", { local: [{ id: "a", t: 5 }], remote: [{ id: "a", t: 9, stored: now }] }, { down: ["a"] });
is("deleted elsewhere: forget it", { local: [{ id: 1, t: 1 }], deleted: [{ id: "1", t: 50 }] }, { forget: ["1"] });
is("deleted elsewhere, then made again here", { local: [{ id: "a", t: 60 }], deleted: [{ id: "a", t: 50 }] }, { up: ["a"] });
is("an emptied server gets everything again, and nothing is deleted here", { local: [{ id: 1, t: 1 }, { id: 2, t: 2 }] }, { up: ["2", "1"] });
is("a cleared browser gets everything again, and nothing is deleted there", { remote: [{ id: "1", t: 1, stored: 0 }] }, { down: ["1"] });
is("no longer wanted: not uploaded, not downloaded, dropped after a day",
  { wanted: (id) => id === "1", local: [{ id: 5, t: 5 }], remote: [{ id: "1", t: 1, stored: 0 }, { id: "2", t: 2, stored: now - DAY - 1 }, { id: "3", t: 3, stored: now - DAY + 1 }] }, { down: ["1"], drop: ["2"] });
is("no longer wanted but still here: only a deletion on the server removes it", { wanted: () => false, local: [{ id: 5, t: 5 }] }, {});
