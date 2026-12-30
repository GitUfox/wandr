import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Two accounts on one device. These tests drive the real fullSync against a
 * fake Supabase and an in-memory localStorage, because the leak they guard
 * against (account A's trips uploaded to account B) lived between the merge
 * core and the session, where a pure merge test cannot see it.
 */
const h = vi.hoisted(() => ({ user: null, rows: [], profiles: [], upserts: [], onSelect: null }));

vi.mock("./supabaseClient.js", () => {
  const from = (table) => ({
    select: () => {
      const mine = () => (table === "trips" ? h.rows : h.profiles).filter(r => r.user_id === h.user?.id);
      const answer = async () => { const data = mine(); await h.onSelect?.(); return { data, error: null }; };
      return { then: (ok, no) => answer().then(ok, no), eq: () => ({ maybeSingle: async () => ({ data: mine()[0] || null, error: null }) }) };
    },
    upsert: async (v) => {
      for (const row of [].concat(v)) {
        h.upserts.push({ table, ...row });
        const list = table === "trips" ? h.rows : h.profiles;
        const i = list.findIndex(r => r.user_id === row.user_id && r.id === row.id);
        if (i >= 0) list[i] = row; else list.push(row);
      }
      return { error: null };
    },
    delete: () => ({ in: () => ({ eq: async () => ({ error: null }) }) }),
  });
  return {
    accountsConfigured: () => true,
    getSupabase: async () => ({
      from,
      auth: {
        getSession: async () => ({ data: { session: h.user ? { user: h.user } : null } }),
        onAuthStateChange: () => {},
        signOut: async () => { h.user = null; return {}; },
      },
    }),
  };
});

const A = { id: "user-a", email: "a@example.com" };
const B = { id: "user-b", email: "b@example.com" };
const trip = (id, savedAt = "2026-12-01T00:00:00.000Z") => ({ id, destination: id, savedAt });

let disk, reload, quota;
const get = (k) => JSON.parse(disk.get(k) || "null");
const put = (k, v) => disk.set(k, JSON.stringify(v));
const live = () => (get("wandr_trips")?.trips || []).map(t => t.id).sort();
const sent = (u) => h.upserts.filter(r => r.table === "trips" && r.user_id === u.id).map(r => r.id).sort();
const seed = (...trips) => put("wandr_trips", { v: 2, trips, activeId: trips.at(-1)?.id ?? null });
const add = (t) => { const s = get("wandr_trips"); put("wandr_trips", { ...s, trips: [...s.trips, t], activeId: t.id }); };

/** A page load: fresh modules, same disk, the session in h.user. */
async function openPage() {
  vi.resetModules();
  const sync = await import("./sync.js");
  await sync.initAccounts();
  await vi.waitFor(() => expect(sync.getAccount().syncing).toBe(false));
  await new Promise(r => setTimeout(r, 5));
  return sync;
}
/** Sign in the way a magic link does: a page load with a new session. */
async function signInAs(user) {
  h.user = user;
  reload.mockClear();
  let sync = await openPage();
  if (reload.mock.calls.length) sync = await openPage(); // the browser reloads
  return sync;
}

beforeEach(() => {
  Object.assign(h, { user: null, rows: [], profiles: [], upserts: [], onSelect: null });
  disk = new Map(); reload = vi.fn(); quota = null;
  globalThis.localStorage = {
    getItem: k => disk.has(k) ? disk.get(k) : null,
    setItem: (k, v) => { if (quota?.(k)) throw new Error("QuotaExceededError"); disk.set(k, String(v)); },
    removeItem: k => disk.delete(k),
    key: i => [...disk.keys()][i] ?? null,
    get length() { return disk.size; },
  };
  globalThis.window = { location: { hash: "", origin: "http://localhost", reload }, addEventListener: () => {} };
});

describe("two accounts on one device", () => {
  it("hides A's trips and profile from B, and uploads none of them", async () => {
    seed(trip("a1"), trip("a2"));
    put("wandr_profile", { savedAt: "2026-12-01T00:00:00Z", party: "A" });
    put("wandr_plan_a1", { planText: "A plan" });
    const s = await signInAs(A);
    expect(sent(A)).toEqual(["a1", "a2"]);
    await s.signOut();
    expect(live()).toEqual(["a1", "a2"]); // sign-out keeps the trips on the device

    await signInAs(B);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(live()).toEqual([]);
    expect(get("wandr_profile")).toBe(null);
    expect(disk.has("wandr_trip")).toBe(false);
    expect(h.upserts.filter(r => r.user_id === B.id)).toEqual([]);
  });

  it("gives A everything back, with plans and an edit that never synced", async () => {
    seed(trip("a1"));
    put("wandr_profile", { savedAt: "2026-12-01T00:00:00Z", party: "A" });
    put("wandr_plan_a1", { planText: "A plan" });
    let s = await signInAs(A);
    add(trip("a-unsynced"));
    await s.signOut();
    s = await signInAs(B);
    await s.signOut();

    await signInAs(A);
    expect(live()).toEqual(["a-unsynced", "a1"]);
    expect(get("wandr_plan_a1").planText).toBe("A plan");
    expect(get("wandr_profile").party).toBe("A");
    expect(sent(A)).toContain("a-unsynced");
    expect(disk.has("wandr_vault_user-a")).toBe(false);
  });

  it("a trip built signed out goes to the next account, without A's trips", async () => {
    seed(trip("a1"));
    const s = await signInAs(A);
    await s.signOut();
    add(trip("guest"));
    await signInAs(B);
    expect(live()).toEqual(["guest"]);
    expect(sent(B)).toEqual(["guest"]);
  });

  it("holds when B's link opens while A is still signed in", async () => {
    seed(trip("a1"));
    await signInAs(A);
    add(trip("a-new"));
    await signInAs(B);
    expect(live()).toEqual([]);
    expect(sent(B)).toEqual([]);
  });

  it("holds when A's session ended without a sign-out", async () => {
    seed(trip("a1"));
    await signInAs(A);
    h.user = null;
    await openPage();
    add(trip("guest"));
    await signInAs(B);
    expect(sent(B)).toEqual(["guest"]);
  });

  it("drops a slow answer that belongs to the previous account", async () => {
    h.rows = [{ user_id: A.id, id: "a-remote", data: trip("a-remote"), plan: null, saved_at: "2026-12-01T00:00:00Z" }];
    h.onSelect = () => { // another tab signs B in while A's rows are in flight
      h.onSelect = null; h.user = B;
      put("wandr_owner", { v: 1, id: B.id, open: true });
    };
    await signInAs(A);
    expect(live()).toEqual([]);
    expect(sent(B)).toEqual([]);
  });
});

describe("one account", () => {
  it("the first sign-in backs up trips that have no owner", async () => {
    seed(trip("mine"));
    await signInAs(A);
    expect(sent(A)).toEqual(["mine"]);
    expect(reload).not.toHaveBeenCalled();
  });

  it("signing in again changes nothing and does not reload", async () => {
    seed(trip("a1"));
    const s = await signInAs(A);
    await s.signOut();
    await signInAs(A);
    expect(live()).toEqual(["a1"]);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("a full disk", () => {
  it("stops the sync and loses nothing when A's trips cannot be moved", async () => {
    seed(trip("a1"));
    let s = await signInAs(A);
    await s.signOut();
    quota = (k) => k.startsWith("wandr_vault_");
    s = await signInAs(B);
    expect(live()).toEqual(["a1"]);
    expect(sent(B)).toEqual([]);
    expect(s.getAccount().lastError).toMatch(/out of storage/);
  });

  it("keeps A's trips when a move fails halfway and runs again", async () => {
    seed(trip("a1"));
    const s = await signInAs(A);
    await s.signOut();
    quota = (k) => k === "wandr_owner";
    await signInAs(B);
    expect(sent(B)).toEqual([]);
    quota = null;
    await signInAs(B);
    expect(sent(B)).toEqual([]);
    await signInAs(A);
    expect(live()).toEqual(["a1"]);
  });
});
