import { afterEach, describe, expect, it } from "vitest";
import { generateSecretKey } from "nostr-tools/pure";
import { hexToNpub, LocalSigner, parsePairingUrl, RemoteError, type WorkerClient } from "@relayllm/nostr-transport";
import { connected, makeHarness, type Harness } from "./harness.ts";

let harnesses: Harness[] = [];
async function harness(...args: Parameters<typeof makeHarness>) {
  const h = await makeHarness(...args);
  harnesses.push(h);
  return h;
}
afterEach(async () => {
  for (const h of harnesses) await h.close();
  harnesses = [];
});

async function ready(c: WorkerClient) {
  await connected(c.pool);
  return c;
}

async function adminSetup(h: Harness) {
  const admin = new LocalSigner(generateSecretKey());
  h.config.access.admins.push({ pubkey: admin.pubkey, label: "owner", addedAt: Date.now() });
  return ready(h.client(admin));
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof RemoteError ? e.code : String(e);
  }
};

describe("remote administration", () => {
  it("answers only admins, not ordinary users or strangers", async () => {
    const h = await harness();
    const user = await ready(h.client(h.newUser()));
    const stranger = await ready(h.client(new LocalSigner(generateSecretKey())));
    expect(await code(user.admin("hello"))).toBe("unauthorized");
    expect(await code(stranger.admin("config.get"))).toBe("unauthorized");

    const admin = await adminSetup(h);
    const hello = (await admin.admin("hello")) as { name: string; npub: string; you: string };
    expect(hello.name).toBe("Test Worker");
    expect(hello.npub).toBe(hexToNpub(h.worker.pubkey));
    expect(hello.you).toBe("owner");
    // An admin needn't be a chat user, and being one grants no chat access.
    expect(await code(admin.serverInfo())).toBe("unauthorized");
  });

  it("manages users, pending requests and admins", async () => {
    const h = await harness();
    const admin = await adminSetup(h);
    const someone = new LocalSigner(generateSecretKey());
    await admin.admin("users.add", { pubkey: hexToNpub(someone.pubkey), label: "Ana" });
    expect(h.config.access.users.find((u) => u.pubkey === someone.pubkey)?.label).toBe("Ana");
    await admin.admin("users.rename", { pubkey: someone.pubkey, label: "Ana B" });
    expect(h.config.access.users.find((u) => u.pubkey === someone.pubkey)?.label).toBe("Ana B");
    await admin.admin("users.remove", { pubkey: someone.pubkey });
    expect(h.config.access.users.some((u) => u.pubkey === someone.pubkey)).toBe(false);
    expect(await code(admin.admin("users.add", { pubkey: "npub1nonsense" }))).toBe("invalid_request");

    h.config.access.pending.push({ pubkey: someone.pubkey, label: "phone", requestedAt: Date.now() });
    await admin.admin("pending.approve", { pubkey: someone.pubkey });
    expect(h.config.access.users.find((u) => u.pubkey === someone.pubkey)?.label).toBe("phone");
    expect(h.config.access.pending).toHaveLength(0);

    const cfg = (await admin.admin("config.get")) as { access: { users: { npub: string }[]; admins: unknown[] }; provider: Record<string, unknown> };
    expect(cfg.access.users.map((u) => u.npub)).toContain(hexToNpub(someone.pubkey));
    expect(cfg.provider).not.toHaveProperty("apiKey");

    // Admins can be removed remotely (including themselves), never added.
    expect(await code(admin.admin("admins.add" as never, { pubkey: someone.pubkey }))).toBe("invalid_request");
    expect(h.config.access.admins).toHaveLength(1);
    await admin.admin("admins.remove", { pubkey: h.config.access.admins[0]!.pubkey });
    expect(h.config.access.admins).toHaveLength(0);
    expect(await code(admin.admin("hello"))).toBe("unauthorized");
  });

  it("creates invite links that pair once, and revokes them", async () => {
    const h = await harness({ config: (c) => (c.clientUrl = "https://example.org/chat/") });
    const admin = await adminSetup(h);
    const made = (await admin.admin("invites.create", { label: "Bibi", days: 2 })) as { link: string; id: string; expiresAt: number };
    const pairing = parsePairingUrl(made.link)!;
    expect(pairing.workerPubkey).toBe(h.worker.pubkey);
    expect(made.expiresAt - Date.now()).toBeGreaterThan(47 * 3600_000);

    const newcomer = new LocalSigner(generateSecretKey());
    const c = await ready(h.client(newcomer));
    expect(await c.pair(pairing.invite)).toBe("approved");
    expect(h.config.access.users.find((u) => u.pubkey === newcomer.pubkey)?.label).toBe("Bibi");

    const second = (await admin.admin("invites.create", {})) as { link: string; id: string };
    const cfg = (await admin.admin("config.get")) as { access: { invites: { id: string }[] } };
    expect(cfg.access.invites.map((i) => i.id)).toEqual([second.id]);
    await admin.admin("invites.revoke", { id: second.id });
    const late = await ready(h.client(new LocalSigner(generateSecretKey())));
    expect(await late.pair(parsePairingUrl(second.link)!.invite)).toBe("pending");
  });

  it("changes models, limits and settings within the config's bounds", async () => {
    const h = await harness();
    const admin = await adminSetup(h);
    await admin.admin("models.hide", { id: "mock-llm-large" });
    expect(h.config.models.exposed).toEqual(["mock-llm-small"]);
    await admin.admin("models.setReasoning", { id: "mock-llm-small", mode: "toggle" });
    expect(h.config.models.reasoning["mock-llm-small"]).toBe("toggle");
    const models = (await admin.admin("models.list")) as { models: { id: string; exposed: boolean }[] };
    expect(models.models.find((m) => m.id === "mock-llm-large")?.exposed).toBe(false);

    await admin.admin("limits.set", { values: { maxTokens: 4096, requestsPerMinute: 5 } });
    expect(h.config.limits.maxTokens).toBe(4096);
    expect(await code(admin.admin("limits.set", { values: { maxConcurrent: 0 } }))).toBe("invalid_request");
    expect(h.config.limits.maxConcurrent).toBe(2);
    expect(await code(admin.admin("limits.set", { values: { secretThing: 1 } }))).toBe("invalid_request");

    await admin.admin("worker.rename", { name: "MacMini" });
    expect(h.config.name).toBe("MacMini");
    expect(await code(admin.admin("worker.setClientUrl", { url: "javascript:alert(1)" }))).toBe("invalid_request");
    await admin.admin("access.setMode", { mode: "public" });
    expect(h.config.access.mode).toBe("public");
  });

  it("refuses a relay list that would cut the worker off, and can't restart without a supervisor", async () => {
    const h = await harness();
    const admin = await adminSetup(h);
    expect(await code(admin.admin("relays.set", { relays: ["wss://elsewhere.example"] }))).toBe("invalid_request");
    const r = (await admin.admin("relays.set", { relays: [h.relay.url, "wss://elsewhere.example"] })) as { restartNeeded: boolean };
    expect(r.restartNeeded).toBe(true);
    expect(h.config.relays).toHaveLength(2);
    const status = (await admin.admin("status")) as { relaysChanged: boolean; relays: unknown[] };
    expect(status.relaysChanged).toBe(true);
    expect(await code(admin.admin("worker.restart"))).toBe("invalid_request");
  });

  it("shows and stops other users' running requests", async () => {
    const h = await harness({ provider: { reply: () => "x ".repeat(400), tokenDelayMs: 20 } });
    const admin = await adminSetup(h);
    const user = await ready(h.client(h.newUser()));
    const handle = user.chat({ model: "mock-llm-small", messages: [{ role: "user", content: "long" }] });
    let active: { id: string; model: string }[] = [];
    for (let i = 0; i < 50 && !active.length; i++) {
      active = ((await admin.admin("status")) as { active: { id: string; model: string }[] }).active;
    }
    expect(active[0]?.model).toBe("mock-llm-small");
    await admin.admin("requests.cancel", { id: active[0]!.id });
    expect((await handle.result).finishReason).toBe("cancelled");
    const log = (await admin.admin("log.tail")) as { lines: string[] };
    expect(Array.isArray(log.lines)).toBe(true);
  });
});
