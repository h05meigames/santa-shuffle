// Santa Shuffle local end-to-end tests.
// Runs the real Netlify Server handler over real HTTP (localhost) with an
// in-memory Blobs stand-in (SANTA_STORE=memory), then serves the static
// folder and checks the main page answers HTTP 200.
// Usage: npm test
import http from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

process.env.SANTA_STORE = "memory";

const handler = (await import("../netlify/server/index.ts")).default;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;

function check(name, cond) {
  if (cond) {
    passed++;
    console.log("PASS " + name);
  } else {
    failed++;
    console.log("FAIL " + name);
  }
}

// Adapt a Node HTTP request to a fetch Request, call the handler, and adapt
// the fetch Response back to a Node response.
function apiServer() {
  return http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = `http://localhost${req.url}`;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers[k] = v;
    }
    const request = new Request(url, {
      method: req.method,
      headers,
      body: body.length > 0 ? body : undefined,
    });
    const response = await handler(request, {});
    const buf = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(buf);
  });
}

function staticServer() {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  return http.createServer(async (req, res) => {
    const path = req.url === "/" ? "/index.html" : req.url.split("?")[0];
    const file = join(root, "public", path);
    if (!existsSync(file)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
    res.end(await readFile(file));
  });
}

async function call(base, path, options = {}) {
  const res = await fetch(base + path, options);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const api = apiServer();
await new Promise((r) => api.listen(0, r));
const apiBase = `http://localhost:${api.address().port}`;

// 1. Health
{
  const r = await call(apiBase, "/api/health");
  check("health 200", r.status === 200 && r.data.ok === true);
}

// 2. Create group, bad names rejected
{
  const bad = await call(apiBase, "/api/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "   " }),
  });
  check("create rejects blank name", bad.status === 400);
  const long = await call(apiBase, "/api/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "x".repeat(61) }),
  });
  check("create rejects overlong name", long.status === 400);
}

const created = await call(apiBase, "/api/groups", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Office <b>Holiday</b> Crew" }),
});
check("create group 201", created.status === 201);
check("group name sanitized (no angle brackets)", created.data.name === "Office bHoliday/b Crew");
const groupId = created.data.id;
const organizerToken = created.data.organizerToken;
check("organizer token unguessable length", typeof organizerToken === "string" && organizerToken.length >= 32);

// 3. Join three members
async function joinMember(name, hints) {
  return call(apiBase, `/api/groups/${groupId}/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, hints }),
  });
}
const alice = await joinMember("Alice", ["Warm socks", "A mystery novel"]);
const bob = await joinMember("Bob <script>", ["Coffee beans"]);
const carol = await joinMember("Carol", ["Tea", "Chocolate", "A plant", "Too many"]);
check("join Alice 201", alice.status === 201);
check("join Bob 201, name sanitized", bob.status === 201 && bob.data.name === "Bob script");
check("join rejects 4 hints", carol.status === 400);
const carol2 = await joinMember("Carol", ["Tea", "Chocolate", "A plant"]);
check("join Carol 201", carol2.status === 201);
check("member tokens unguessable", alice.data.token.length >= 32 && alice.data.token !== bob.data.token);

// 4. Public view hides tokens, hints, assignments
{
  const view = await call(apiBase, `/api/groups/${groupId}`);
  check("public view 200", view.status === 200);
  check("public view has no tokens", !("organizerToken" in view.data) && JSON.stringify(view.data).indexOf(alice.data.token) === -1);
  check("public view hides hint text", JSON.stringify(view.data).indexOf("Warm socks") === -1);
  check("public view memberCount 3", view.data.memberCount === 3);
}

// 5. Reveal before draw is rejected
{
  const r = await call(apiBase, `/api/groups/${groupId}/reveal?token=${alice.data.token}`);
  check("reveal before draw 409", r.status === 409);
}

// 6. Lock with wrong token fails, lock with right token works
{
  const wrong = await call(apiBase, `/api/groups/${groupId}/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken: "nope" }),
  });
  check("lock with wrong token 403", wrong.status === 403);
  const ok = await call(apiBase, `/api/groups/${groupId}/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken }),
  });
  check("lock with organizer token 200", ok.status === 200 && ok.data.locked === true);
}

// 7. Draw before lock is impossible (tested on a fresh group), join after lock fails
{
  const g2 = await call(apiBase, "/api/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Second group" }),
  });
  const early = await call(apiBase, `/api/groups/${g2.data.id}/draw`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken: g2.data.organizerToken }),
  });
  check("draw before lock 409", early.status === 409);
  const lateJoin = await joinMember("Dave", []);
  check("join after lock 409", lateJoin.status === 409);
}

// 8. Draw once, second draw rejected
{
  const draw = await call(apiBase, `/api/groups/${groupId}/draw`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken }),
  });
  check("draw 200", draw.status === 200 && draw.data.drawn === true);
  const again = await call(apiBase, `/api/groups/${groupId}/draw`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken }),
  });
  check("second draw 409", again.status === 409);
}

// 9. Reveal: correct token shows only own recipient, derangement holds
{
  const members = [
    { name: "Alice", token: alice.data.token },
    { name: "Bob script", token: bob.data.token },
    { name: "Carol", token: carol2.data.token },
  ];
  let derangementOk = true;
  for (const m of members) {
    const r = await call(apiBase, `/api/groups/${groupId}/reveal?token=${m.token}`);
    if (r.status !== 200) { derangementOk = false; break; }
    if (r.data.yourName !== m.name) { derangementOk = false; break; }
    if (r.data.recipientName === m.name) { derangementOk = false; break; }
    if (!Array.isArray(r.data.recipientHints)) { derangementOk = false; break; }
  }
  check("reveal works for all 3 tokens, nobody draws self", derangementOk);
  const wrong = await call(apiBase, `/api/groups/${groupId}/reveal?token=invalid-token`);
  check("reveal with wrong token 404", wrong.status === 404);
  const aliceReveal = await call(apiBase, `/api/groups/${groupId}/reveal?token=${alice.data.token}`);
  check("reveal shows recipient hints only", aliceReveal.data.recipientHints.length >= 0 && !("token" in aliceReveal.data));
}

// 10. Stale-reading store: the live bug. Replay the production scenario.
process.env.SANTA_STORE = "stale";
{
  const g = await call(apiBase, "/api/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Stale group" }),
  });
  check("stale: create group 201", g.status === 201);
  const gid = g.data.id;
  const org = g.data.organizerToken;
  async function sjoin(name, hints) {
    return call(apiBase, `/api/groups/${gid}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, hints }),
    });
  }
  const ana = await sjoin("Ana", ["Socks"]);
  const budi = await sjoin("Budi", ["Book"]);
  const cici = await sjoin("Cici", ["Tea"]);
  check("stale: Ana joins 201", ana.status === 201);
  check("stale: Budi joins 201", budi.status === 201);
  check("stale: Cici joins 201", cici.status === 201);
  const view = await call(apiBase, `/api/groups/${gid}`);
  check("stale: all 3 members kept", view.status === 200 && view.data.memberCount === 3);
  const lock = await call(apiBase, `/api/groups/${gid}/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken: org }),
  });
  check("stale: lock 200", lock.status === 200 && lock.data.locked === true);
  const dedi = await sjoin("Dedi", []);
  check("stale: join after lock 409", dedi.status === 409);
  const draw = await call(apiBase, `/api/groups/${gid}/draw`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken: org }),
  });
  check("stale: draw 200", draw.status === 200 && draw.data.drawn === true);
  const draw2 = await call(apiBase, `/api/groups/${gid}/draw`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken: org }),
  });
  check("stale: second draw 409", draw2.status === 409);
  let staleRevealOk = true;
  for (const m of [ana, budi, cici]) {
    const r = await call(apiBase, `/api/groups/${gid}/reveal?token=${m.data.token}`);
    if (r.status !== 200) { staleRevealOk = false; break; }
    if (r.data.yourName !== m.data.name) { staleRevealOk = false; break; }
    if (r.data.recipientName === m.data.name) { staleRevealOk = false; break; }
  }
  check("stale: every reveal works, derangement holds", staleRevealOk);
  const finalView = await call(apiBase, `/api/groups/${gid}`);
  check("stale: final memberCount still 3", finalView.data.memberCount === 3);
}

// 11. Stale-long store: lag far beyond the round-1 verify budget (25 reads
// per write). Strong reads bypass the lag, so the full flow still passes.
process.env.SANTA_STORE = "stale-long";
{
  const g = await call(apiBase, "/api/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Stale-long group" }),
  });
  check("stale-long: create group 201", g.status === 201);
  const gid = g.data.id;
  const org = g.data.organizerToken;
  async function ljoin(name, hints) {
    return call(apiBase, `/api/groups/${gid}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, hints }),
    });
  }
  const ana = await ljoin("Ana", ["Socks"]);
  const budi = await ljoin("Budi", ["Book"]);
  const cici = await ljoin("Cici", ["Tea"]);
  check("stale-long: Ana joins 201", ana.status === 201);
  check("stale-long: Budi joins 201", budi.status === 201);
  check("stale-long: Cici joins 201", cici.status === 201);
  const view = await call(apiBase, `/api/groups/${gid}`);
  check("stale-long: all 3 members kept", view.status === 200 && view.data.memberCount === 3);
  const lock = await call(apiBase, `/api/groups/${gid}/lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken: org }),
  });
  check("stale-long: lock 200", lock.status === 200 && lock.data.locked === true);
  const dedi = await ljoin("Dedi", []);
  check("stale-long: join after lock 409", dedi.status === 409);
  const draw = await call(apiBase, `/api/groups/${gid}/draw`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken: org }),
  });
  check("stale-long: draw 200", draw.status === 200 && draw.data.drawn === true);
  const draw2 = await call(apiBase, `/api/groups/${gid}/draw`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizerToken: org }),
  });
  check("stale-long: second draw 409", draw2.status === 409);
  let longRevealOk = true;
  for (const m of [ana, budi, cici]) {
    const r = await call(apiBase, `/api/groups/${gid}/reveal?token=${m.data.token}`);
    if (r.status !== 200) { longRevealOk = false; break; }
    if (r.data.yourName !== m.data.name) { longRevealOk = false; break; }
    if (r.data.recipientName === m.data.name) { longRevealOk = false; break; }
  }
  check("stale-long: every reveal works, derangement holds", longRevealOk);
  const health = await call(apiBase, "/api/health");
  check("stale-long: health reports strong consistency", health.data.consistency === "strong");
}

// 12. Stale-nostrong store: the runtime has no uncached edge, so strong
// reads throw BlobsConsistencyError and the server falls back to eventual
// reads. Under 25-read lag the create cannot converge in budget, so it
// must answer an honest 503 (no false success), and health must report
// the fallback.
process.env.SANTA_STORE = "stale-nostrong";
{
  const g = await call(apiBase, "/api/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Nostrong group" }),
  });
  check("stale-nostrong: create without strong reads answers 503, not a false 201", g.status === 503);
  const health = await call(apiBase, "/api/health");
  check("stale-nostrong: health reports eventual consistency", health.data.consistency === "eventual");
}
process.env.SANTA_STORE = "memory";

api.close();

// 10. Static folder serves the main page
const web = staticServer();
await new Promise((r) => web.listen(0, r));
const webBase = `http://localhost:${web.address().port}`;
{
  const res = await fetch(webBase + "/");
  const text = await res.text();
  check("static / returns 200", res.status === 200);
  check("static / contains Santa Shuffle title", text.includes("Santa Shuffle"));
  const js = await fetch(webBase + "/app.js");
  check("static /app.js returns 200", js.status === 200);
  const css = await fetch(webBase + "/styles.css");
  check("static /styles.css returns 200", css.status === 200);
}
web.close();

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
