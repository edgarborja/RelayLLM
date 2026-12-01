import { afterEach, describe, expect, it } from "vitest";
import { generateSecretKey } from "nostr-tools/pure";
import { envelope } from "@relayllm/protocol";
import { LocalSigner, RemoteError, type WorkerClient } from "@relayllm/nostr-transport";
import { addPending, createInvite, DailyQuota, redeemInvite } from "../src/access.ts";
import { defaultConfig } from "../src/config.ts";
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

const fresh = () => new LocalSigner(generateSecretKey());
async function ready(c: WorkerClient) {
  await connected(c.pool);
  return c;
}
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof RemoteError ? e.code : String(e);
  }
};
async function adminOf(h: Harness) {
  const admin = fresh();
  h.config.access.admins.push({ pubkey: admin.pubkey, label: "owner", addedAt: Date.now() });
  return ready(h.client(admin));
}
const CONTROL = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

describe("pairing under a flood of strangers", () => {
  it("still accepts a valid invite after the shared budget is spent", async () => {
    const h = await harness();
    for (let i = 0; i < 60; i++) {
      await h.worker.gateway.handle({ sender: fresh().pubkey, recipient: h.worker.pubkey, payload: envelope({ type: "pair.request", label: "x" }), size: 100 });
    }
    expect(h.config.access.pending.length).toBeLessThanOrEqual(30);
    const token = createInvite(h.config, 3600, "friend");
    const invitee = fresh();
    expect(await (await ready(h.client(invitee))).pair(token, "web client")).toBe("approved");
    expect(h.config.access.users.find((u) => u.pubkey === invitee.pubkey)?.label).toBe("friend");
  });
});

describe("names chosen by other people", () => {
  it("lose control characters and direction overrides", () => {
    const cfg = defaultConfig();
    const token = createInvite(cfg, 3600);
    const a = fresh();
    expect(redeemInvite(cfg, token, a.pubkey, "\u001b]0;pwn\u0007\u001b[2JBob")).toBe(true);
    expect(cfg.access.users[0]!.label).toBe("]0;pwn[2JBob");
    addPending(cfg, fresh().pubkey, "\u009b31mEve‮gnp.exe");
    expect(cfg.access.pending[0]!.label).not.toMatch(CONTROL);
  });
});

describe("admin changes stay within safe bounds", () => {
  it("refuses limits that would overflow timers", async () => {
    const h = await harness();
    const admin = await adminOf(h);
    expect(await code(admin.admin("limits.set", { values: { requestTimeoutSec: 3_000_000 } }))).toBe("invalid_request");
    expect(await code(admin.admin("limits.set", { values: { maxRequestBytes: 50_000_000 } }))).toBe("invalid_request");
    expect(h.config.limits.requestTimeoutSec).toBe(1800);
  });

  it("only takes a plain public https:// chat page URL, and logs the change", async () => {
    const h = await harness();
    const admin = await adminOf(h);
    for (const url of ["https://%", "http://example.org/", "https://u:p@example.org/", "https://example.org/?x=1", "https://example.org/#a", "https://192.168.1.5/chat/"]) {
      expect(await code(admin.admin("worker.setClientUrl", { url })), url).toBe("invalid_request");
    }
    await admin.admin("worker.setClientUrl", { url: "https://example.org/chat/" });
    expect(h.config.clientUrl).toBe("https://example.org/chat/");
    const log = (await admin.admin("log.tail")) as { lines: string[] };
    expect(Array.isArray(log.lines)).toBe(true);
  });

  it("adds only public wss:// relays remotely, keeping configured ones", async () => {
    const h = await harness();
    const admin = await adminOf(h);
    for (const extra of ["ws://127.0.0.1:9/x", "ws://relay.example", "wss://10.0.0.1", "wss://router.local", "wss://[::1]:7000"]) {
      expect(await code(admin.admin("relays.set", { relays: [h.relay.url, extra] })), extra).toBe("invalid_request");
    }
    // The harness relay is ws://127.0.0.1, but it is already configured.
    await admin.admin("relays.set", { relays: [h.relay.url, "wss://relay.example"] });
    expect(h.config.relays).toEqual([h.relay.url, "wss://relay.example"]);
  });
});

describe("public mode budgets", () => {
  it("limits generations at once from all public users together", async () => {
    const h = await harness({
      provider: { reply: () => "x ".repeat(400), tokenDelayMs: 20 },
      config: (c) => {
        c.access.mode = "public";
        c.limits.maxConcurrent = 4;
        c.limits.publicMaxConcurrent = 1;
      },
    });
    const first = await ready(h.client(fresh()));
    const second = await ready(h.client(fresh()));
    const running = first.chat({ model: "mock-llm-small", messages: [{ role: "user", content: "long" }] });
    await new Promise((r) => setTimeout(r, 300));
    expect(await code(second.chat({ model: "mock-llm-small", messages: [{ role: "user", content: "hi" }] }).result)).toBe("busy");
    // Allowlisted users keep their slots.
    const user = await ready(h.client(h.newUser()));
    expect((await user.chat({ model: "mock-llm-small", messages: [{ role: "user", content: "hi" }] }).result).finishReason).toBe("stop");
    running.cancel();
  });

  it("refuses new keys once the daily table is full", () => {
    const q = new DailyQuota(3);
    const day = new Date("2026-01-01T12:00:00Z");
    for (const k of ["a", "b", "c"]) expect(q.take(k, 10, day)).toBe(true);
    expect(q.take("d", 10, day)).toBe(false);
    expect(q.take("a", 10, day)).toBe(true);
    expect(q.take("d", 10, new Date("2026-01-02T12:00:00Z"))).toBe(true);
  });
});
