import { generateSecretKey } from "nostr-tools/pure";
import { LocalSigner, RelayPool, WorkerClient, type RelayStatus, type Signer } from "@relayllm/nostr-transport";
import type { AdminOp } from "@relayllm/protocol";

/**
 * The admin page's connection to one worker: its own relay pool and
 * per-session reply key, signing requests with the user's identity.
 */
export class AdminLink {
  readonly #pool: RelayPool;
  readonly #client: WorkerClient;
  #relays: RelayStatus[];
  readonly #listeners = new Set<(r: RelayStatus[]) => void>();

  constructor(workerPubkey: string, relays: string[], identity: Signer) {
    const session = new LocalSigner(generateSecretKey());
    this.#pool = new RelayPool(relays, {
      authSigner: (t) => session.signEvent(t),
      onStatus: (r) => {
        this.#relays = r;
        for (const l of this.#listeners) l(r);
      },
    });
    this.#client = new WorkerClient({ pool: this.#pool, identity, workerPubkey, session, requestTimeoutMs: 15_000 });
    this.#relays = this.#pool.status();
    this.#client.start();
  }

  get relays(): RelayStatus[] {
    return this.#relays;
  }

  onRelays(fn: (r: RelayStatus[]) => void): () => void {
    this.#listeners.add(fn);
    fn(this.#relays);
    return () => this.#listeners.delete(fn);
  }

  call<T>(op: AdminOp, args?: Record<string, unknown>): Promise<T> {
    return this.#client.admin(op, args) as Promise<T>;
  }

  kick(): void {
    this.#pool.kick();
  }

  close(): void {
    this.#client.stop();
    this.#pool.close();
    this.#listeners.clear();
  }
}

// ------------------------------------------------------------ results

export interface Hello {
  name: string;
  npub: string;
  software: string;
  instance: string;
  startedAt: number;
  you: string | null;
}

export interface Person {
  pubkey: string;
  npub: string;
  label?: string;
  addedAt?: number;
  requestedAt?: number;
}

export interface Invite {
  id: string;
  label: string | null;
  expiresAt: number;
  createdAt: number | null;
}

export interface AdminConfig {
  name: string;
  clientUrl: string;
  relays: string[];
  provider: { kind: string; baseUrl: string; streaming: boolean; hasApiKey: boolean };
  access: { mode: "private" | "public"; users: Person[]; pending: Person[]; admins: Person[]; invites: Invite[] };
  models: { exposed: string[]; manual: string[]; reasoning: Record<string, string> };
  limits: Record<string, number>;
  monitoring: { host: boolean; intervalSec: number; engineMetrics: boolean };
}

export interface ActiveRequest {
  id: string;
  userNpub: string;
  userLabel: string | null;
  model: string;
  elapsedMs: number;
  state: string;
  answerTokens: number;
  reasoningTokens: number;
}

export interface Status {
  pid: number;
  startedAt: number;
  instance: string;
  provider: { kind: string; baseUrl: string; ok: boolean; latencyMs?: number; detail?: string };
  relays: RelayStatus[];
  relaysChanged: boolean;
  active: ActiveRequest[];
}

export interface AdminModel {
  id: string;
  type: string | null;
  contextLength: number | null;
  chat: boolean;
  loaded: boolean | null;
  discovered: boolean;
  manual: boolean;
  exposed: boolean;
  reasoning: string | null;
}
