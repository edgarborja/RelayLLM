import { z } from "zod";
import type { AdminOp } from "@relayllm/protocol";
import { buildPairingUrl, hexToNpub, isPrivateHost, normalizeRelayUrl, npubToHex, type RelayStatus } from "@relayllm/nostr-transport";
import { REASONING_MODES, type ProviderAdapter, type ProviderHealth } from "@relayllm/provider-adapters";
import { addUser, cleanLabel, createInvite, removeUser } from "./access.ts";
import { ConfigSchema, type Config } from "./config.ts";
import { AdminError, type Gateway } from "./gateway.ts";
import type { LogRing } from "./log.ts";

/**
 * Remote administration: what an admin npub (added with `relayllm admin add`)
 * may read and change. Everything goes through the same config file the CLI
 * edits. Provider, identity, key storage and anything outside the config are
 * deliberately absent.
 */
export interface AdminDeps {
  getConfig: () => Config;
  mutateConfig: (fn: (cfg: Config) => void) => Config;
  gateway: () => Gateway;
  provider: ProviderAdapter;
  pubkey: string;
  software: string;
  /** Random per process: tells two processes with the same key apart. */
  instance: string;
  startedAt: number;
  /** Relays the running process actually uses (config changes apply on restart). */
  runningRelays: string[];
  relayStatus: () => RelayStatus[];
  reconnectRelays: () => void;
  health: () => ProviderHealth;
  log: LogRing;
  /** Record a change the owner should be able to find later (logged at WARN). */
  audit?: (message: string, fields: Record<string, unknown>) => void;
  /** Restart the worker process; resolves once it is about to go away. */
  restart: () => Promise<{ how: string }>;
  now?: () => number;
}

const MAX_INVITE_DAYS = 30;
const pubkeyArg = z.string().min(1).max(200);
const labelArg = z.string().max(200).transform((s) => cleanLabel(s) ?? "");
const modelArg = z.string().min(1).max(256);

/** Limits an admin may change, with the same bounds as the config file. */
const LIMIT_KEYS = [
  "maxConcurrent",
  "perUserConcurrent",
  "requestsPerMinute",
  "publicRequestsPerMinute",
  "publicRequestsPerDay",
  "publicTotalRequestsPerMinute",
  "publicMaxConcurrent",
  "requestTimeoutSec",
  "inactivityTimeoutSec",
  "heartbeatSec",
  "maxRequestBytes",
  "maxMessages",
  "maxResponseChars",
  "maxTokens",
  "maxSystemPromptChars",
  "maxSchemaChars",
] as const;

const ARGS = {
  hello: z.object({}),
  status: z.object({}),
  "config.get": z.object({}),
  "models.list": z.object({}),
  "log.tail": z.object({ lines: z.number().int().min(1).max(300).optional() }),
  "users.add": z.object({ pubkey: pubkeyArg, label: labelArg.optional() }),
  "users.rename": z.object({ pubkey: pubkeyArg, label: labelArg }),
  "users.remove": z.object({ pubkey: pubkeyArg }),
  "pending.approve": z.object({ pubkey: pubkeyArg, label: labelArg.optional() }),
  "pending.deny": z.object({ pubkey: pubkeyArg }),
  "invites.create": z.object({ label: labelArg.optional(), days: z.number().min(0.01).max(MAX_INVITE_DAYS).optional() }),
  "invites.revoke": z.object({ id: z.string().regex(/^[0-9a-f]{16}$/) }),
  "admins.remove": z.object({ pubkey: pubkeyArg }),
  "access.setMode": z.object({ mode: z.enum(["private", "public"]) }),
  "models.expose": z.object({ id: modelArg }),
  "models.hide": z.object({ id: modelArg }),
  "models.setReasoning": z.object({ id: modelArg, mode: z.enum(REASONING_MODES).nullable() }),
  "limits.set": z.object({ values: z.partialRecord(z.enum(LIMIT_KEYS), z.number().int()) }),
  "monitoring.set": z.object({ host: z.boolean().optional(), intervalSec: z.number().int().optional(), engineMetrics: z.boolean().optional() }),
  "worker.rename": z.object({ name: z.string().max(200).transform((s) => cleanLabel(s) ?? "").pipe(z.string().min(1)) }),
  "worker.setClientUrl": z.object({ url: z.string().max(500) }),
  "relays.set": z.object({ relays: z.array(z.string().max(300)).min(1).max(10) }),
  "relays.reconnect": z.object({}),
  "requests.cancel": z.object({ id: z.string().min(1).max(64) }),
  "worker.restart": z.object({}),
} satisfies Record<AdminOp, z.ZodType>;

type Args<O extends AdminOp> = z.infer<(typeof ARGS)[O]>;

const bad = (message: string) => new AdminError("invalid_request", message);
const notFound = (message: string) => new AdminError("not_found", message);

function hexOf(s: string): string {
  const hex = npubToHex(s);
  if (!hex) throw bad("That is not a valid npub.");
  return hex;
}

const inviteId = (hash: string) => hash.slice(0, 16);

/**
 * The chat page URL that invite links point to. Only a plain https:// address:
 * no credentials, query or fragment (the link adds its own), no local hosts.
 */
function clientUrlOf(input: string): string {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw bad("That isn't a valid URL.");
  }
  if (u.protocol !== "https:") throw bad("The chat page URL must start with https://.");
  if (u.username || u.password || u.search || u.hash) throw bad("The chat page URL can't contain a user name, password, ? or #.");
  if (isPrivateHost(u.hostname)) throw bad("The chat page URL must be a public address.");
  return u.href;
}

/** Re-validate a changed config so an admin can't write anything the file couldn't hold. */
function checked(cfg: Config): void {
  const r = ConfigSchema.safeParse(cfg);
  if (!r.success) throw bad(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
}

export function createAdmin(d: AdminDeps): (op: AdminOp, rawArgs: Record<string, unknown>, sender: string) => Promise<unknown> {
  const now = () => d.now?.() ?? Date.now();

  /** Apply a change and validate it; a failed check leaves the config as it was. */
  const change = (fn: (cfg: Config) => void): Config => {
    let error: unknown;
    const cfg = d.mutateConfig((c) => {
      const draft = structuredClone(c);
      try {
        fn(draft);
        checked(draft);
      } catch (e) {
        error = e;
        return;
      }
      Object.assign(c, draft);
    });
    if (error) throw error;
    return cfg;
  };

  const handlers: { [O in AdminOp]: (a: Args<O>, sender: string) => unknown } = {
    hello: (_a, sender) => {
      const cfg = d.getConfig();
      return {
        name: cfg.name,
        npub: hexToNpub(d.pubkey),
        software: d.software,
        instance: d.instance,
        startedAt: d.startedAt,
        you: cfg.access.admins.find((x) => x.pubkey === sender)?.label ?? null,
      };
    },

    status: () => {
      const cfg = d.getConfig();
      const label = (pk: string) => cfg.access.users.find((u) => u.pubkey === pk)?.label ?? null;
      const configured = cfg.relays.map((r) => normalizeRelayUrl(r) ?? r);
      return {
        pid: process.pid,
        startedAt: d.startedAt,
        instance: d.instance,
        provider: { kind: cfg.provider.kind, baseUrl: cfg.provider.baseUrl, ...d.health() },
        relays: d.relayStatus(),
        relaysChanged: configured.join(" ") !== d.runningRelays.join(" "),
        active: d.gateway().activeRequests().map((r) => ({ ...r, userNpub: hexToNpub(r.user), userLabel: label(r.user), user: undefined })),
      };
    },

    "config.get": () => {
      const cfg = d.getConfig();
      const t = now();
      const person = (p: { pubkey: string }) => ({ ...p, npub: hexToNpub(p.pubkey) });
      return {
        name: cfg.name,
        clientUrl: cfg.clientUrl,
        relays: cfg.relays,
        provider: { kind: cfg.provider.kind, baseUrl: cfg.provider.baseUrl, streaming: cfg.provider.streaming, hasApiKey: cfg.provider.hasApiKey },
        access: {
          mode: cfg.access.mode,
          users: cfg.access.users.map(person),
          pending: cfg.access.pending.map(person),
          admins: cfg.access.admins.map(person),
          // Only a hash of each invite is stored: the link can't be shown again.
          invites: cfg.access.invites
            .filter((i) => i.expiresAt > t)
            .map((i) => ({ id: inviteId(i.hash), label: i.label ?? null, expiresAt: i.expiresAt, createdAt: i.createdAt ?? null })),
        },
        models: cfg.models,
        limits: cfg.limits,
        monitoring: cfg.monitoring,
      };
    },

    "models.list": async () => {
      const cfg = d.getConfig();
      let discovered: { id: string; type?: string; contextLength?: number; chat: boolean; loaded?: boolean }[] = [];
      let error: string | null = null;
      try {
        discovered = await d.provider.listModels();
      } catch (e) {
        error = (e as Error).message.slice(0, 200);
      }
      const all = new Map(discovered.map((m) => [m.id, { ...m, discovered: true }]));
      for (const id of [...cfg.models.manual, ...cfg.models.exposed]) if (!all.has(id)) all.set(id, { id, chat: true, discovered: false });
      return {
        error,
        models: [...all.values()].map((m) => ({
          id: m.id,
          type: m.type ?? null,
          contextLength: m.contextLength ?? null,
          chat: m.chat,
          loaded: m.loaded ?? null,
          discovered: m.discovered,
          manual: cfg.models.manual.includes(m.id),
          exposed: cfg.models.exposed.includes(m.id),
          reasoning: cfg.models.reasoning[m.id] ?? null,
          systemPromptStyle: cfg.models.systemPromptStyle[m.id] ?? null,
        })),
      };
    },

    "log.tail": (a) => ({ lines: d.log.tail(a.lines ?? 200) }),

    "users.add": (a) => {
      const hex = hexOf(a.pubkey);
      change((c) => addUser(c, hex, a.label || undefined, now()));
      return { pubkey: hex };
    },

    "users.rename": (a) => {
      const hex = hexOf(a.pubkey);
      change((c) => {
        const u = c.access.users.find((x) => x.pubkey === hex);
        if (!u) throw notFound("That user isn't on the list.");
        u.label = a.label || undefined;
      });
      return {};
    },

    "users.remove": (a) => {
      const hex = hexOf(a.pubkey);
      change((c) => {
        if (!c.access.users.some((u) => u.pubkey === hex)) throw notFound("That user isn't on the list.");
        removeUser(c, hex);
      });
      return { stopped: d.gateway().stopUser(hex) };
    },

    "pending.approve": (a) => {
      const hex = hexOf(a.pubkey);
      change((c) => {
        const p = c.access.pending.find((x) => x.pubkey === hex);
        if (!p) throw notFound("No pending request from that npub.");
        addUser(c, hex, a.label || p.label, now());
      });
      return {};
    },

    "pending.deny": (a) => {
      const hex = hexOf(a.pubkey);
      change((c) => {
        c.access.pending = c.access.pending.filter((p) => p.pubkey !== hex);
      });
      return {};
    },

    "invites.create": (a) => {
      let token = "";
      const days = a.days ?? 7;
      const cfg = change((c) => {
        token = createInvite(c, Math.round(days * 86400), a.label || undefined, now());
      });
      const inv = cfg.access.invites.at(-1)!;
      const link = cfg.clientUrl ? buildPairingUrl(cfg.clientUrl, { workerPubkey: d.pubkey, relays: cfg.relays, name: cfg.name, invite: token }) : null;
      // The token is shown only now; the worker keeps its hash.
      return { link, token: link ? null : token, id: inviteId(inv.hash), expiresAt: inv.expiresAt };
    },

    "invites.revoke": (a) => {
      change((c) => {
        const before = c.access.invites.length;
        c.access.invites = c.access.invites.filter((i) => inviteId(i.hash) !== a.id);
        if (c.access.invites.length === before) throw notFound("That invite doesn't exist (used, expired or revoked).");
      });
      return {};
    },

    "admins.remove": (a) => {
      const hex = hexOf(a.pubkey);
      change((c) => {
        if (!c.access.admins.some((x) => x.pubkey === hex)) throw notFound("That npub isn't an admin.");
        c.access.admins = c.access.admins.filter((x) => x.pubkey !== hex);
      });
      return {};
    },

    "access.setMode": (a) => {
      change((c) => {
        c.access.mode = a.mode;
      });
      return {};
    },

    "models.expose": (a) => {
      change((c) => {
        if (!c.models.exposed.includes(a.id)) c.models.exposed.push(a.id);
      });
      return {};
    },

    "models.hide": (a) => {
      change((c) => {
        c.models.exposed = c.models.exposed.filter((x) => x !== a.id);
      });
      return {};
    },

    "models.setReasoning": (a) => {
      change((c) => {
        if (a.mode) c.models.reasoning[a.id] = a.mode;
        else delete c.models.reasoning[a.id];
      });
      return {};
    },

    "limits.set": (a) => {
      change((c) => {
        for (const [k, v] of Object.entries(a.values)) (c.limits as Record<string, number>)[k] = v as number;
      });
      return {};
    },

    "monitoring.set": (a) => {
      const before = d.getConfig().monitoring.engineMetrics;
      change((c) => {
        if (a.host !== undefined) c.monitoring.host = a.host;
        if (a.intervalSec !== undefined) c.monitoring.intervalSec = a.intervalSec;
        if (a.engineMetrics !== undefined) c.monitoring.engineMetrics = a.engineMetrics;
      });
      // The provider adapter is built at start.
      return { restartNeeded: a.engineMetrics !== undefined && a.engineMetrics !== before };
    },

    "worker.rename": (a) => {
      change((c) => {
        c.name = a.name;
      });
      return {};
    },

    "worker.setClientUrl": (a) => {
      const url = a.url ? clientUrlOf(a.url) : "";
      const before = d.getConfig().clientUrl;
      change((c) => {
        c.clientUrl = url;
      });
      // Invite links point here, so a change is worth spotting in the log.
      if (url !== before) d.audit?.("chat page URL changed by admin", { from: before || "(none)", to: url || "(none)" });
      return {};
    },

    "relays.set": (a) => {
      const relays = [...new Set(a.relays.map((r) => normalizeRelayUrl(r)))];
      if (relays.some((r) => !r)) throw bad("Every relay must be a wss:// URL.");
      // A relay URL is fetched by the worker, so a new one must be a public
      // wss:// address: never plain ws:// (an HTTP GET to any path) or a host on
      // this machine or its network. Relays already configured are kept as they are.
      const configured = new Set(d.getConfig().relays.map((r) => normalizeRelayUrl(r) ?? r));
      for (const r of relays as string[]) {
        if (configured.has(r)) continue;
        const u = new URL(r);
        if (u.protocol !== "wss:") throw bad(`${r}: relays added remotely must use wss://.`);
        if (isPrivateHost(u.hostname)) throw bad(`${r}: relays added remotely must be public addresses. Add local relays with the CLI.`);
      }
      // Keep at least one relay that works right now, so the admin page can
      // still reach the worker after it restarts.
      const open = new Set(d.relayStatus().filter((s) => s.state === "open").map((s) => s.url));
      if (!relays.some((r) => open.has(r!))) throw bad("Keep at least one relay that is connected now, or you could lose contact with the worker.");
      const before = d.getConfig().relays;
      change((c) => {
        c.relays = relays as string[];
      });
      d.audit?.("relays changed by admin (applies on restart)", { from: before.join(" "), to: relays.join(" ") });
      return { restartNeeded: true };
    },

    "relays.reconnect": () => {
      d.reconnectRelays();
      return {};
    },

    "requests.cancel": (a) => {
      if (!d.gateway().stopRequest(a.id)) throw notFound("That request isn't running any more.");
      return {};
    },

    "worker.restart": async () => d.restart(),
  };

  return async (op, rawArgs, sender) => {
    const schema = ARGS[op] as z.ZodType;
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) throw bad(`Invalid arguments for ${op}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"} ${i.message}`).join("; ")}`.slice(0, 400));
    return (handlers[op] as (a: unknown, s: string) => unknown)(parsed.data, sender);
  };
}
