/**
 * Device owner: which account the trips on this device belong to.
 *
 * Sign-out leaves the trips on the device. Without an owner, the next account
 * that signs in here uploads them as its own. This module moves the previous
 * account's trips, profile and deletion records aside, and brings them back
 * when that account signs in again.
 *
 *   wandr_owner       -> { v: 1, id, open, tripIds, profileSavedAt }
 *   wandr_vault_<id>  -> { v: 1, trips, activeId, profile, tombstones }
 *
 * open: true   the account is signed in, so everything on the device is its own.
 * open: false  the account signed out. tripIds and profileSavedAt record what
 *              was its own at that moment. A trip built after that has no owner,
 *              and the next account to sign in adopts it.
 *
 * No owner record (a device from before this module, or a traveler who never
 * signed in) means the first account to sign in adopts everything. That is the
 * "sign in to back up" promise.
 *
 * Plans stay under wandr_plan_<trip id>. Nothing reads a plan without its trip,
 * and a second copy of every plan can exceed the storage quota.
 *
 * Hidden is not encrypted. The vault keeps trips out of the app and out of the
 * other account. It does not stop a person who opens the browser's dev tools.
 */
import { loadTripStore, saveTripStore, mirrorLegacyPlan } from "./tripStore.js";

const OWNER_KEY     = "wandr_owner";
const PROFILE_KEY   = "wandr_profile";
const TOMBSTONE_KEY = "wandr_tombstones";
const LEGACY_TRIP   = "wandr_trip";
const vaultKeyFor   = (id) => `wandr_vault_${id}`;

const read = (k) => {
  try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; }
};
// Writes throw on a full disk. claimDevice depends on that to stop the sync.
const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));

export function readOwner() {
  const o = read(OWNER_KEY);
  return o?.v === 1 && typeof o.id === "string" ? o : null;
}

// ── Pure split (unit-tested) ──────────────────────────────────────────────────

/** Divide the device's data into the owner's part and the part with no owner. */
export function splitByOwner({ trips, profile, tombstones }, owner) {
  const ids = new Set(owner.tripIds || []);
  const ownsId = (id) => owner.open || ids.has(id);
  const ownsProfile = !!profile && (owner.open || profile.savedAt === owner.profileSavedAt);
  return {
    owned: {
      trips:      trips.filter(t => ownsId(t.id)),
      tombstones: tombstones.filter(t => ownsId(t.id)),
      profile:    ownsProfile ? profile : null,
    },
    free: {
      trips:      trips.filter(t => !ownsId(t.id)),
      tombstones: tombstones.filter(t => !ownsId(t.id)),
      profile:    ownsProfile ? null : profile,
    },
  };
}

/** Join two lists by id. The first list wins. */
const joinById = (a, b) => {
  const seen = new Set(a.map(x => x.id));
  return [...a, ...b.filter(x => !seen.has(x.id))];
};

// ── Device operations ─────────────────────────────────────────────────────────

const loadDevice = () => ({
  store:      loadTripStore(),
  profile:    read(PROFILE_KEY),
  tombstones: read(TOMBSTONE_KEY) || [],
});

/**
 * Call before any sync with the signed-in account's id.
 *   "same"      the device already belongs to this account, or had no owner.
 *   "switched"  another account's data was moved aside. Reload the page: the
 *               screen can still hold that account's trip in memory.
 *   "failed"    the data could not be moved. The caller must not sync.
 */
export function claimDevice(accountId) {
  try {
    const owner = readOwner();
    if (!owner || owner.id === accountId) {
      if (!owner || !owner.open) write(OWNER_KEY, { v: 1, id: accountId, open: true });
      return "same";
    }

    const { store, profile, tombstones } = loadDevice();
    const { owned, free } = splitByOwner({ trips: store.trips, profile, tombstones }, owner);

    // The vault is written first. If a later step fails, the next attempt
    // starts again and joins with this copy, so no trip is lost.
    const old = read(vaultKeyFor(owner.id));
    write(vaultKeyFor(owner.id), {
      v: 1,
      trips:      joinById(owned.trips, old?.trips || []),
      activeId:   owned.trips.some(t => t.id === store.activeId) ? store.activeId : old?.activeId ?? null,
      profile:    owned.profile || old?.profile || null,
      tombstones: joinById(owned.tombstones, old?.tombstones || []),
    });

    const back  = read(vaultKeyFor(accountId));
    const trips = joinById(free.trips, back?.trips || []);
    const wanted = [store.activeId, back?.activeId].find(id => trips.some(t => t.id === id));
    if (!saveTripStore({ ...store, trips, activeId: wanted ?? trips.at(-1)?.id ?? null })) return "failed";

    // The legacy mirrors describe the active trip, which was the other account's.
    if (!trips.length) localStorage.removeItem(LEGACY_TRIP);
    mirrorLegacyPlan(null);

    const nextProfile = free.profile || back?.profile || null;
    if (nextProfile) write(PROFILE_KEY, nextProfile);
    else localStorage.removeItem(PROFILE_KEY);
    write(TOMBSTONE_KEY, joinById(free.tombstones, back?.tombstones || []));

    write(OWNER_KEY, { v: 1, id: accountId, open: true });
    localStorage.removeItem(vaultKeyFor(accountId));
    return "switched";
  } catch {
    return "failed";
  }
}

/**
 * Call when the session ends. Records what belongs to the account now, so a
 * trip built later on this device is not counted as its own.
 */
export function releaseDevice() {
  const owner = readOwner();
  if (!owner?.open) return;
  const { store, profile, tombstones } = loadDevice();
  try {
    write(OWNER_KEY, {
      v: 1, id: owner.id, open: false,
      tripIds: [...store.trips, ...tombstones].map(t => t.id),
      profileSavedAt: profile?.savedAt ?? null,
    });
  } catch { /* stays open: everything still counts as this account's */ }
}
