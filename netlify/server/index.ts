// Santa Shuffle - Secret Santa group draw.
// Netlify Server entry point. All draw rules are enforced here, not in the UI:
// one draw per group, draw only after lock, unguessable tokens, a token
// reveals only its own assignment, no joining or hint edits after lock.
import { getStore } from "@netlify/blobs";
import type { Context, Config } from "@netlify/server";
import { randomBytes, randomUUID } from "node:crypto";

export const config: Config = { path: "/api/*" };

const MAX_GROUP_NAME = 60;
const MAX_MEMBER_NAME = 40;
const MAX_HINT = 80;
const MAX_HINTS = 3;
const MAX_MEMBERS = 50;

interface Member {
  id: string;
  name: string;
  hints: string[];
  token: string;
}

interface Group {
  id: string;
  name: string;
  createdAt: string;
  locked: boolean;
  drawn: boolean;
  organizerToken: string;
  members: Member[];
  assignments: Record<string, string> | null;
}

// ---------------------------------------------------------------------------
// Storage. Production uses Netlify Blobs. When SANTA_STORE=memory (local
// tests only) an in-memory store with the same interface is used instead.
// ---------------------------------------------------------------------------
interface KVStore {
  get(key: string, opts?: { strong?: boolean }): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

const memoryStores = new Map<string, Map<string, string>>();

function memoryStore(name: string): KVStore {
  let bucket = memoryStores.get(name);
  if (!bucket) {
    bucket = new Map<string, string>();
    memoryStores.set(name, bucket);
  }
  return {
    get: async (key: string) => bucket.get(key) ?? null,
    set: async (key: string, value: string) => {
      bucket.set(key, value);
    },
  };
}

function blobsStore(): KVStore {
  const store = getStore("santa-shuffle");
  return {
    get: (key: string, opts?: { strong?: boolean }) =>
      opts?.strong
        ? store.get(key, { type: "text", consistency: "strong" })
        : store.get(key, { type: "text" }),
    set: async (key: string, value: string) => {
      await store.set(key, value);
    },
  };
}

// Whether strong reads work in this runtime. Unknown until the first
// strong read is attempted; "eventual" once the runtime answers
// BlobsConsistencyError (no uncached edge configured for strong reads).
let strongReadStatus: "unknown" | "strong" | "eventual" = "unknown";
let strongUnavailable = false;

// A strong read asks Blobs to bypass its edge cache. Some runtimes have
// no uncached edge for strong reads, so the SDK throws
// BlobsConsistencyError; this wrapper detects that once and falls back
// to eventual reads for the rest of the process lifetime. The
// verify-after-write loop stays as the safety net either way.
function withStrongFallback(inner: KVStore): KVStore {
  return {
    get: async (key: string, opts?: { strong?: boolean }) => {
      if (opts?.strong && !strongUnavailable) {
        try {
          const value = await inner.get(key, { strong: true });
          strongReadStatus = "strong";
          return value;
        } catch (err) {
          if (err instanceof Error && err.name === "BlobsConsistencyError") {
            strongUnavailable = true;
            strongReadStatus = "eventual";
            return inner.get(key);
          }
          throw err;
        }
      }
      // No strong read was requested, or strong reads are known to be
      // unavailable: a plain eventual read. Never forward { strong: true }
      // to the inner store here, or it would throw again.
      return inner.get(key);
    },
    set: (key: string, value: string) => inner.set(key, value),
  };
}

function dataStore(): KVStore {
  const mode = process.env.SANTA_STORE;
  if (mode === "memory") return withStrongFallback(memoryStore("santa-shuffle"));
  if (mode === "stale") return withStrongFallback(staleStore("santa-shuffle", 3));
  if (mode === "stale-long") return withStrongFallback(staleStore("santa-shuffle", 25));
  if (mode === "stale-nostrong") return withStrongFallback(staleStore("santa-shuffle", 25, true));
  return withStrongFallback(blobsStore());
}

// Stale-reading store (local tests only). Simulates Netlify Blobs reads
// returning stale values for a few reads after a write: a changed write
// stays invisible for `lagReads` reads, then converges. Re-writing
// identical content does not re-arm the lag. A strong read bypasses the
// lag entirely (it models a read that skips the edge cache), unless
// `noStrong` is set, in which case a strong read throws the same
// BlobsConsistencyError the real SDK throws when the runtime has no
// uncached edge for strong reads.
const staleStores = new Map<string, { visible: Map<string, string | null>; pending: Map<string, { value: string; readsLeft: number }> }>();

function staleStore(name: string, lagReads: number, noStrong = false): KVStore {
  let state = staleStores.get(name);
  if (!state) {
    state = { visible: new Map<string, string | null>(), pending: new Map<string, { value: string; readsLeft: number }>() };
    staleStores.set(name, state);
  }
  const { visible, pending } = state;
  return {
    get: async (key: string, opts?: { strong?: boolean }) => {
      if (opts?.strong) {
        if (noStrong) {
          const err = new Error(
            "Netlify Blobs has failed to perform a read using strong consistency because the environment has not been configured with a 'uncachedEdgeURL' property",
          );
          err.name = "BlobsConsistencyError";
          throw err;
        }
        const strongPending = pending.get(key);
        if (strongPending) {
          visible.set(key, strongPending.value);
          pending.delete(key);
          return strongPending.value;
        }
        return visible.get(key) ?? null;
      }
      const p = pending.get(key);
      if (p) {
        if (p.readsLeft > 0) {
          p.readsLeft--;
          return visible.get(key) ?? null;
        }
        visible.set(key, p.value);
        pending.delete(key);
        return p.value;
      }
      return visible.get(key) ?? null;
    },
    set: async (key: string, value: string) => {
      const p = pending.get(key);
      const effective = p ? p.value : (visible.get(key) ?? null);
      if (effective === value) return;
      pending.set(key, { value, readsLeft: lagReads });
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function error(message: string, status: number): Response {
  return json({ error: message }, status);
}

// Strip control characters and angle brackets, collapse whitespace, trim,
// and enforce a max length. Returns null when the result is empty or invalid.
function clean(input: unknown, max: number): string | null {
  if (typeof input !== "string") return null;
  const s = input
    .replace(/[<>]/g, "")
    .replace(/[\x00-\x1F\x7F]/g, "")
    .trim()
    .replace(/\s+/g, " ");
  if (s.length === 0 || s.length > max) return null;
  return s;
}

function newId(): string {
  return randomBytes(9).toString("base64url");
}

function newToken(): string {
  return randomUUID() + randomUUID();
}

async function loadGroup(store: KVStore, id: string): Promise<Group | null> {
  const raw = await store.get(`group:${id}`, { strong: true });
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Group;
  } catch {
    return null;
  }
}

async function saveGroup(store: KVStore, group: Group): Promise<void> {
  await store.set(`group:${group.id}`, JSON.stringify(group));
}

// Netlify Blobs edge reads can return stale values for seconds after a
// write, so a plain read-modify-write can silently drop an update. All
// loads use strong reads (see withStrongFallback), and every mutation
// additionally saves, re-reads, and compares; on mismatch it reloads the
// freshest state, re-applies the mutation idempotently, and retries.
const VERIFY_ATTEMPTS = 8;
const VERIFY_BACKOFF_MS = [250, 250, 500, 500, 1000, 1000, 2000, 2000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type Reapply = "applied" | "already" | "locked" | "full" | "not-locked" | "too-few" | "conflict";

async function saveGroupVerified(
  store: KVStore,
  group: Group,
  reapply: (fresh: Group) => Reapply,
): Promise<Group | Reapply | null> {
  const fresh0 = await loadGroup(store, group.id);
  let current = group;
  if (fresh0) {
    const result = reapply(fresh0);
    if (result !== "applied" && result !== "already") return result;
    current = fresh0;
  }
  for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt++) {
    await saveGroup(store, current);
    const seen = await loadGroup(store, current.id);
    if (seen && JSON.stringify(seen) === JSON.stringify(current)) return seen;
    if (attempt === VERIFY_ATTEMPTS - 1) break;
    await sleep(VERIFY_BACKOFF_MS[Math.min(attempt, VERIFY_BACKOFF_MS.length - 1)]);
    const fresh = await loadGroup(store, current.id);
    if (!fresh) continue;
    const result = reapply(fresh);
    if (result !== "applied" && result !== "already") return result;
    current = fresh;
  }
  return null;
}

function publicGroup(group: Group) {
  return {
    id: group.id,
    name: group.name,
    createdAt: group.createdAt,
    locked: group.locked,
    drawn: group.drawn,
    memberCount: group.members.length,
    members: group.members.map((m) => ({
      id: m.id,
      name: m.name,
      hintCount: m.hints.length,
    })),
  };
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json();
    if (body && typeof body === "object" && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

// Sattolo's algorithm: produces a single cycle, which is a derangement
// (nobody is mapped to themselves) for n >= 2.
function derange(ids: string[]): string[] {
  const a = [...ids];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * i);
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
export default async (req: Request, _context: Context): Promise<Response> => {
  const url = new URL(req.url);
  const path = url.pathname;
  const store = dataStore();

  if (path === "/api/health" && req.method === "GET") {
    return json({ ok: true, app: "santa-shuffle", consistency: strongReadStatus });
  }

  // POST /api/groups - create a group. Returns the organizer token once.
  if (path === "/api/groups" && req.method === "POST") {
    const body = await readBody(req);
    if (!body) return error("Invalid JSON body", 400);
    const name = clean(body.name, MAX_GROUP_NAME);
    if (name === null) {
      return error("Group name is required (1 to 60 characters)", 400);
    }
    const group: Group = {
      id: newId(),
      name,
      createdAt: new Date().toISOString(),
      locked: false,
      drawn: false,
      organizerToken: newToken(),
      members: [],
      assignments: null,
    };
    const saved = await saveGroupVerified(store, group, (fresh) =>
      JSON.stringify(fresh) === JSON.stringify(group) ? "already" : "conflict",
    );
    if (saved === null || typeof saved === "string") return error("Storage is temporarily unavailable, please try again", 503);
    return json(
      { id: saved.id, name: saved.name, organizerToken: saved.organizerToken },
      201,
    );
  }

  const groupMatch = path.match(/^\/api\/groups\/([A-Za-z0-9_-]+)(\/join|\/lock|\/draw|\/reveal)?$/);
  if (!groupMatch) return error("Not found", 404);
  const groupId = groupMatch[1];
  const action = groupMatch[2] ?? "";
  const group = await loadGroup(store, groupId);
  if (!group) return error("Group not found", 404);

  // GET /api/groups/:id - public view (no tokens, no assignments, no hints).
  if (action === "" && req.method === "GET") {
    return json(publicGroup(group));
  }

  // POST /api/groups/:id/join - join before lock with name + up to 3 hints.
  if (action === "/join" && req.method === "POST") {
    if (group.locked) {
      return error("This group is locked, no new members can join", 409);
    }
    if (group.members.length >= MAX_MEMBERS) {
      return error("This group is full", 409);
    }
    const body = await readBody(req);
    if (!body) return error("Invalid JSON body", 400);
    const name = clean(body.name, MAX_MEMBER_NAME);
    if (name === null) {
      return error("Your name is required (1 to 40 characters)", 400);
    }
    const rawHints = Array.isArray(body.hints) ? body.hints : [];
    if (rawHints.length > MAX_HINTS) {
      return error("At most 3 gift hints allowed", 400);
    }
    const hints: string[] = [];
    for (const h of rawHints) {
      const c = clean(h, MAX_HINT);
      if (c !== null) hints.push(c);
    }
    const member: Member = {
      id: newId(),
      name,
      hints,
      token: newToken(),
    };
    group.members.push(member);
    const saved = await saveGroupVerified(store, group, (fresh) => {
      if (fresh.members.some((m) => m.id === member.id)) return "already";
      if (fresh.locked) return "locked";
      if (fresh.members.length >= MAX_MEMBERS) return "full";
      fresh.members.push(member);
      return "applied";
    });
    if (saved === null) return error("Storage is temporarily unavailable, please try again", 503);
    if (saved === "locked") return error("This group is locked, no new members can join", 409);
    if (saved === "full") return error("This group is full", 409);
    return json({ memberId: member.id, name: member.name, token: member.token }, 201);
  }

  // POST /api/groups/:id/lock - organizer locks the group (needs 2+ members).
  if (action === "/lock" && req.method === "POST") {
    const body = await readBody(req);
    if (!body || body.organizerToken !== group.organizerToken) {
      return error("Invalid organizer token", 403);
    }
    if (group.locked) return error("Group is already locked", 409);
    if (group.members.length < 2) {
      return error("Need at least 2 members to lock the group", 400);
    }
    group.locked = true;
    const saved = await saveGroupVerified(store, group, (fresh) => {
      if (fresh.locked) return "already";
      if (fresh.members.length < 2) return "too-few";
      fresh.locked = true;
      return "applied";
    });
    if (saved === null) return error("Storage is temporarily unavailable, please try again", 503);
    if (saved === "too-few") return error("Need at least 2 members to lock the group", 400);
    if (saved === "already") return error("Group is already locked", 409);
    if (typeof saved === "string") return error("Storage is temporarily unavailable, please try again", 503);
    return json(publicGroup(saved));
  }

  // POST /api/groups/:id/draw - organizer draws once, after lock.
  if (action === "/draw" && req.method === "POST") {
    const body = await readBody(req);
    if (!body || body.organizerToken !== group.organizerToken) {
      return error("Invalid organizer token", 403);
    }
    if (!group.locked) {
      return error("Lock the group before the draw", 409);
    }
    if (group.drawn) {
      return error("The draw has already happened, it cannot run twice", 409);
    }
    const ids = group.members.map((m) => m.id);
    const shuffled = derange(ids);
    const assignments: Record<string, string> = {};
    for (let i = 0; i < ids.length; i++) {
      assignments[ids[i]] = shuffled[i];
    }
    group.assignments = assignments;
    group.drawn = true;
    const saved = await saveGroupVerified(store, group, (fresh) => {
      if (fresh.drawn) return "already";
      if (!fresh.locked) return "not-locked";
      const freshIds = fresh.members.map((m) => m.id);
      const freshShuffled = derange(freshIds);
      const freshAssignments: Record<string, string> = {};
      for (let i = 0; i < freshIds.length; i++) freshAssignments[freshIds[i]] = freshShuffled[i];
      fresh.assignments = freshAssignments;
      fresh.drawn = true;
      return "applied";
    });
    if (saved === null) return error("Storage is temporarily unavailable, please try again", 503);
    if (saved === "not-locked") return error("Lock the group before the draw", 409);
    if (saved === "already") return error("The draw has already happened, it cannot run twice", 409);
    if (typeof saved === "string") return error("Storage is temporarily unavailable, please try again", 503);
    return json({ drawn: true, memberCount: saved.members.length });
  }

  // GET /api/groups/:id/reveal?token=... - a token reveals only its own
  // recipient and that recipient's hints.
  if (action === "/reveal" && req.method === "GET") {
    const token = url.searchParams.get("token");
    if (!token) return error("Missing token", 400);
    if (!group.drawn || !group.assignments) {
      return error("The draw has not happened yet", 409);
    }
    const member = group.members.find((m) => m.token === token);
    if (!member) return error("Invalid link", 404);
    const recipientId = group.assignments[member.id];
    const recipient = group.members.find((m) => m.id === recipientId);
    if (!recipient) return error("Invalid link", 404);
    return json({
      yourName: member.name,
      recipientName: recipient.name,
      recipientHints: recipient.hints,
    });
  }

  return error("Not found", 404);
};
