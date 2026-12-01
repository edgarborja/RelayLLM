import { MAX_RELAYS } from "@relayllm/nostr-transport";
import type { WorkerProfile } from "./db.ts";

/**
 * Update a known worker. A link never renames it or drops its relays (anyone
 * can send a link naming your worker); it can only add relays.
 */
export function mergeWorker(existing: WorkerProfile, profile: WorkerProfile, fromLink: boolean): WorkerProfile {
  if (!fromLink) return { ...existing, name: profile.name || existing.name, relays: profile.relays };
  return { ...existing, relays: [...new Set([...existing.relays, ...profile.relays])].slice(0, MAX_RELAYS) };
}
