import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { DEFAULT_RELAYS, hexToNpub, npubToHex, RemoteError, type RelayStatus } from "@relayllm/nostr-transport";
import { Onboarding } from "../components/Onboarding.tsx";
import { IconCheck, IconCopy, IconRefresh } from "../components/icons.tsx";
import { LocalDB, type WorkerProfile } from "../lib/db.ts";
import { loadStoredIdentity, type UnlockedIdentity } from "../lib/identity.ts";
import { AdminLink, type AdminConfig, type AdminModel, type Hello, type Status } from "./link.ts";

// ------------------------------------------------------------ helpers

const CHAT_URL = "../";

function applyTheme(): void {
  try {
    const theme = (JSON.parse(localStorage.getItem("relayllm.prefs.v1") ?? "{}") as { theme?: string }).theme;
    if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme);
  } catch {
    /* default theme */
  }
}

const workerFromUrl = (): string | null => {
  const w = new URLSearchParams(location.search).get("worker");
  return w ? npubToHex(w) : null;
};

const short = (npub: string) => `${npub.slice(0, 12)}…${npub.slice(-6)}`;
const when = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString() : "—");
function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172_800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} days`;
}
const errText = (e: unknown) => (e as Error).message || String(e);

function CopyText({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="icon-btn small"
      aria-label="Copy"
      title="Copy"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? <IconCheck /> : <IconCopy />}
    </button>
  );
}

/** Asks for a second click instead of a browser dialog. */
function Confirm({ label, confirm = "Confirm?", onConfirm, danger = true, disabled }: { label: string; confirm?: string; onConfirm: () => void; danger?: boolean; disabled?: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      disabled={disabled}
      className={`btn small ${armed && danger ? "danger" : ""}`}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onConfirm();
      }}
    >
      {armed ? confirm : label}
    </button>
  );
}

function RelayDots({ relays }: { relays: RelayStatus[] }) {
  return (
    <span className="relay-dots" title={relays.map((r) => `${r.url}: ${r.state}${r.lastError ? ` (${r.lastError})` : ""}`).join("\n")}>
      {relays.map((r) => (
        <span key={r.url} className={`dot ${r.state === "open" ? "ok" : "bad"}`} />
      ))}
    </span>
  );
}

// ------------------------------------------------------------ app

export function AdminApp() {
  const [stored] = useState(loadStoredIdentity);
  const [me, setMe] = useState<UnlockedIdentity | null>(null);
  const [workers, setWorkers] = useState<WorkerProfile[] | null>(null);
  useEffect(applyTheme, []);

  const onUnlocked = useCallback(async (u: UnlockedIdentity) => {
    const db = await LocalDB.open(u.stored.pubkey, u.dataKey);
    try {
      setWorkers(await db.listWorkers());
    } finally {
      db.close();
    }
    setMe(u);
  }, []);

  if (!stored) {
    return (
      <div className="center-screen">
        <div className="card auth-card">
          <h2>Worker admin</h2>
          <p className="muted">There is no RelayLLM identity in this browser yet. Open the chat first, then come back from the worker menu.</p>
          <a className="btn primary wide" href={CHAT_URL}>
            Open the chat
          </a>
        </div>
      </div>
    );
  }
  if (!me || !workers) return <Onboarding stored={stored} onUnlocked={(u) => void onUnlocked(u)} fromInvite={false} />;
  return <Admin me={me} workers={workers} />;
}

type Tab = "overview" | "users" | "invites" | "models" | "settings" | "log";
const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "users", label: "Users" },
  { id: "invites", label: "Invites" },
  { id: "models", label: "Models" },
  { id: "settings", label: "Settings" },
  { id: "log", label: "Log" },
];

function Admin({ me, workers }: { me: UnlockedIdentity; workers: WorkerProfile[] }) {
  const wanted = workerFromUrl();
  const [workerId, setWorkerId] = useState<string | null>(wanted ?? (workers.length === 1 ? workers[0]!.id : null));
  const profile = workers.find((w) => w.id === workerId);

  if (!workerId) {
    return (
      <div className="center-screen">
        <div className="card auth-card">
          <h2>Which worker?</h2>
          {workers.length === 0 && <p className="muted">No workers in this browser. Add one in the chat first.</p>}
          {workers.map((w) => (
            <button key={w.id} className="btn wide" onClick={() => setWorkerId(w.id)}>
              {w.name}
            </button>
          ))}
          <a className="btn ghost wide" href={CHAT_URL}>
            Back to chat
          </a>
        </div>
      </div>
    );
  }
  return <Console key={workerId} me={me} workerPubkey={workerId} relays={profile?.relays.length ? profile.relays : [...DEFAULT_RELAYS]} knownName={profile?.name} />;
}

type Phase = { kind: "waiting"; note?: string } | { kind: "denied" } | { kind: "ready"; hello: Hello };

function Console({ me, workerPubkey, relays, knownName }: { me: UnlockedIdentity; workerPubkey: string; relays: string[]; knownName?: string }) {
  const [link] = useState(() => new AdminLink(workerPubkey, relays, me.signer));
  const [relayState, setRelayState] = useState<RelayStatus[]>(link.relays);
  const [phase, setPhase] = useState<Phase>({ kind: "waiting" });
  const [tab, setTab] = useState<Tab>("overview");
  const [config, setConfig] = useState<AdminConfig | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const myNpub = hexToNpub(me.stored.pubkey);

  useEffect(() => {
    const off = link.onRelays(setRelayState);
    return () => {
      off();
      link.close();
    };
  }, [link]);

  // Call the worker until it answers (it may be starting, or relays may be connecting).
  useEffect(() => {
    if (phase.kind !== "waiting") return;
    let stop = false;
    const tryHello = async () => {
      try {
        const hello = await link.call<Hello>("hello");
        if (!stop) setPhase({ kind: "ready", hello });
      } catch (e) {
        if (stop) return;
        if (e instanceof RemoteError && e.code === "unauthorized") return setPhase({ kind: "denied" });
        const note = e instanceof RemoteError && e.code === "invalid_request" ? "This worker's software is older than the admin page: update and restart it." : undefined;
        setPhase({ kind: "waiting", note });
        setTimeout(() => !stop && void tryHello(), 4000);
      }
    };
    const t = setTimeout(() => void tryHello(), 500);
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [link, phase.kind]);

  const reloadConfig = useCallback(async () => {
    try {
      setConfig(await link.call<AdminConfig>("config.get"));
    } catch (e) {
      setNotice({ text: errText(e), error: true });
    }
  }, [link]);

  // Fresh data on every tab switch, and every 20 s while the page is visible.
  useEffect(() => {
    if (phase.kind !== "ready") return;
    void reloadConfig();
    const t = setInterval(() => document.visibilityState === "visible" && void reloadConfig(), 20_000);
    return () => clearInterval(t);
  }, [phase.kind, reloadConfig, tab]);

  /** Run a change, report it, and reload the configuration. */
  const act = useCallback(
    async <T,>(op: Parameters<AdminLink["call"]>[0], args: Record<string, unknown> | undefined, done?: string | ((r: T) => string | null)): Promise<T | null> => {
      setNotice(null);
      try {
        const r = await link.call<T>(op, args);
        const text = typeof done === "function" ? done(r) : done;
        if (text) setNotice({ text });
        void reloadConfig();
        return r;
      } catch (e) {
        setNotice({ text: errText(e), error: true });
        return null;
      }
    },
    [link, reloadConfig],
  );

  const name = phase.kind === "ready" ? phase.hello.name : (knownName ?? "Worker");

  return (
    <div className="admin">
      <header className="admin-head">
        <a className="btn ghost small" href={`${CHAT_URL}`}>
          ← Chat
        </a>
        <div className="admin-title">
          <span className="logo-mark small" aria-hidden>
            R
          </span>
          <strong className="ellipsis">{name}</strong>
          <span className="muted small">admin</span>
        </div>
        <div className="spacer" />
        <RelayDots relays={relayState} />
      </header>

      {phase.kind === "waiting" && (
        <div className="admin-body">
          <div className="card admin-card">
            <h3>Waiting for the worker…</h3>
            <p className="muted">
              Calling <span className="mono">{short(hexToNpub(workerPubkey))}</span> through {relays.length} relay{relays.length === 1 ? "" : "s"}. This
              takes a few seconds; if it doesn't answer, check that <code>relayllm start</code> is running.
            </p>
            {phase.note && <p className="error-text">{phase.note}</p>}
          </div>
        </div>
      )}

      {phase.kind === "denied" && (
        <div className="admin-body">
          <div className="card admin-card">
            <h3>Not an admin of this worker</h3>
            <p>The worker answered, but your identity can't manage it. On the worker machine, run:</p>
            <pre className="cmd">
              relayllm admin add {myNpub}
              <CopyText text={`relayllm admin add ${myNpub}`} />
            </pre>
            <button className="btn" onClick={() => setPhase({ kind: "waiting" })}>
              Try again
            </button>
          </div>
        </div>
      )}

      {phase.kind === "ready" && (
        <>
          <nav className="admin-tabs" role="tablist">
            {TABS.map((t) => (
              <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "active" : ""} onClick={() => setTab(t.id)}>
                {t.label}
                {t.id === "users" && config?.access.pending.length ? <span className="badge">{config.access.pending.length}</span> : null}
              </button>
            ))}
          </nav>
          <div className="admin-body">
            {notice && (
              <p className={`notice ${notice.error ? "error" : ""}`} role="status">
                {notice.text}
                <button className="icon-btn small" aria-label="Dismiss" onClick={() => setNotice(null)}>
                  ×
                </button>
              </p>
            )}
            {tab === "overview" && <Overview link={link} act={act} />}
            {tab === "users" && config && <Users config={config} me={me.stored.pubkey} act={act} />}
            {tab === "invites" && config && <Invites config={config} act={act} />}
            {tab === "models" && <Models link={link} act={act} />}
            {tab === "settings" && config && <Settings config={config} act={act} />}
            {tab === "log" && <Log link={link} />}
            {!config && tab !== "overview" && tab !== "models" && tab !== "log" && <p className="muted">Loading…</p>}
          </div>
        </>
      )}
    </div>
  );
}

type Act = <T>(op: Parameters<AdminLink["call"]>[0], args: Record<string, unknown> | undefined, done?: string | ((r: T) => string | null)) => Promise<T | null>;

function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card admin-card">
      <div className="row">
        <h3>{title}</h3>
        <div className="spacer" />
        {actions}
      </div>
      {children}
    </section>
  );
}

// ------------------------------------------------------------ overview

function Overview({ link, act }: { link: AdminLink; act: Act }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await link.call<Status>("status"));
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, [link]);

  useEffect(() => {
    void load();
    const t = setInterval(() => document.visibilityState === "visible" && void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (!restarting) return;
    const t = setTimeout(() => setRestarting(false), 20_000);
    return () => clearTimeout(t);
  }, [restarting]);

  return (
    <>
      {error && <p className="error-text">{error}</p>}
      <Section title="Worker" actions={<button className="icon-btn small" aria-label="Refresh" onClick={() => void load()}><IconRefresh /></button>}>
        {status ? (
          <dl className="kv">
            <dt>AI engine</dt>
            <dd>
              <span className={status.provider.ok ? "ok-text" : "danger-text"}>{status.provider.ok ? "reachable" : "unreachable"}</span> · {status.provider.kind} at{" "}
              <span className="mono">{status.provider.baseUrl}</span>
              {status.provider.latencyMs !== undefined && ` · ${status.provider.latencyMs} ms`}
              {!status.provider.ok && status.provider.detail && <span className="muted"> ({status.provider.detail})</span>}
            </dd>
            <dt>Running for</dt>
            <dd>
              {ago(status.startedAt)} <span className="muted">(pid {status.pid})</span>
            </dd>
          </dl>
        ) : (
          <p className="muted">Loading…</p>
        )}
        <div className="row">
          <Confirm
            label="Restart worker"
            confirm="Restart now?"
            disabled={restarting}
            onConfirm={() => {
              setRestarting(true);
              void act<{ how: string }>("worker.restart", {}, "Restarting. The worker is back in a few seconds; active requests are stopped.");
            }}
          />
        </div>
      </Section>

      <Section title="Relays" actions={<button className="btn small" onClick={() => void act("relays.reconnect", {}, "Reconnecting the relays that aren't connected.").then(() => setTimeout(() => void load(), 3000))}>Reconnect</button>}>
        {status?.relaysChanged && <p className="warn-text small">The relay list was changed. Restart the worker to use it.</p>}
        <table className="admin-table">
          <tbody>
            {(status?.relays ?? []).map((r) => (
              <tr key={r.url}>
                <td className="mono">{r.url}</td>
                <td className={r.state === "open" ? "ok-text" : "danger-text"}>{r.state}</td>
                <td className="muted small">{r.lastError ?? (r.connectedSince ? `since ${ago(r.connectedSince)} ago` : "")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title={`Active requests (${status?.active.length ?? 0})`}>
        {status && status.active.length === 0 && <p className="muted">Nothing is being generated right now.</p>}
        {status && status.active.length > 0 && (
          <table className="admin-table">
            <thead>
              <tr>
                <th>User</th>
                <th>Model</th>
                <th>State</th>
                <th>Time</th>
                <th>Tokens</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {status.active.map((r) => (
                <tr key={r.id}>
                  <td title={r.userNpub}>{r.userLabel ?? short(r.userNpub)}</td>
                  <td className="mono small">{r.model}</td>
                  <td>{r.state}</td>
                  <td>{Math.round(r.elapsedMs / 1000)} s</td>
                  <td title="estimated: reasoning / answer">
                    ~{r.reasoningTokens} / {r.answerTokens}
                  </td>
                  <td>
                    <Confirm label="Stop" onConfirm={() => void act("requests.cancel", { id: r.id }, "Stopped.").then(() => void load())} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </>
  );
}

// ------------------------------------------------------------ users

function Users({ config, me, act }: { config: AdminConfig; me: string; act: Act }) {
  const [npub, setNpub] = useState("");
  const [label, setLabel] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const { users, pending, admins, mode } = config.access;

  const add = (e: FormEvent) => {
    e.preventDefault();
    void act("users.add", { pubkey: npub.trim(), label: label.trim() || undefined }, "User added.").then((r) => {
      if (r) {
        setNpub("");
        setLabel("");
      }
    });
  };

  return (
    <>
      {pending.length > 0 && (
        <Section title={`Access requests (${pending.length})`}>
          <table className="admin-table">
            <tbody>
              {pending.map((p) => (
                <tr key={p.pubkey}>
                  <td>{p.label || <span className="muted">no name</span>}</td>
                  <td className="mono small" title={p.npub}>
                    {short(p.npub)}
                  </td>
                  <td className="muted small">{p.requestedAt ? `${ago(p.requestedAt)} ago` : ""}</td>
                  <td className="actions">
                    <button className="btn small primary" onClick={() => void act("pending.approve", { pubkey: p.pubkey }, "Approved.")}>
                      Approve
                    </button>
                    <button className="btn small" onClick={() => void act("pending.deny", { pubkey: p.pubkey }, "Request removed.")}>
                      Deny
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      <Section title={`Users (${users.length})`}>
        <table className="admin-table">
          <tbody>
            {users.map((u) => (
              <tr key={u.pubkey}>
                <td>
                  {editing === u.pubkey ? (
                    <input
                      autoFocus
                      defaultValue={u.label ?? ""}
                      maxLength={64}
                      onBlur={(e) => {
                        setEditing(null);
                        if (e.target.value.trim() !== (u.label ?? "")) void act("users.rename", { pubkey: u.pubkey, label: e.target.value.trim() }, "Renamed.");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        if (e.key === "Escape") setEditing(null);
                      }}
                    />
                  ) : (
                    <button className="link-btn" title="Rename" onClick={() => setEditing(u.pubkey)}>
                      {u.label || <span className="muted">no name</span>}
                    </button>
                  )}
                  {u.pubkey === me && <span className="pill tiny">you</span>}
                </td>
                <td className="mono small" title={u.npub}>
                  {short(u.npub)} <CopyText text={u.npub} />
                </td>
                <td className="muted small">{u.addedAt ? new Date(u.addedAt).toLocaleDateString() : ""}</td>
                <td className="actions">
                  <Confirm label="Remove" confirm="Remove?" onConfirm={() => void act("users.remove", { pubkey: u.pubkey }, "Removed. Their running requests were stopped.")} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <form className="row" onSubmit={add}>
          <input placeholder="npub1…" value={npub} onChange={(e) => setNpub(e.target.value)} spellCheck={false} />
          <input placeholder="Name (optional)" value={label} maxLength={64} onChange={(e) => setLabel(e.target.value)} />
          <button className="btn primary" disabled={!npub.trim()}>
            Add user
          </button>
        </form>
      </Section>

      <Section title="Who can use this worker">
        <div className="segmented">
          <button className={mode === "private" ? "active" : ""} onClick={() => mode !== "private" && void act("access.setMode", { mode: "private" }, "Private: only the users above.")}>
            Only these users
          </button>
          <Confirm
            label="Anyone (public)"
            confirm="Let anyone use it?"
            disabled={mode === "public"}
            onConfirm={() => void act("access.setMode", { mode: "public" }, "Public: anyone on Nostr can use the worker within the public limits.")}
          />
        </div>
        {mode === "public" && (
          <p className="warn-text small">
            Public: anyone can run prompts on this machine, up to {config.limits.publicRequestsPerMinute}/min and {config.limits.publicRequestsPerDay}/day each.
          </p>
        )}
      </Section>

      <Section title={`Admins (${admins.length})`}>
        <p className="muted small">
          Admins can do everything on this page. Add one on the worker machine with <code>relayllm admin add &lt;npub&gt;</code>; it can't be done from here.
        </p>
        <table className="admin-table">
          <tbody>
            {admins.map((a) => (
              <tr key={a.pubkey}>
                <td>
                  {a.label || <span className="muted">no name</span>}
                  {a.pubkey === me && <span className="pill tiny">you</span>}
                </td>
                <td className="mono small" title={a.npub}>
                  {short(a.npub)}
                </td>
                <td className="actions">
                  <Confirm
                    label="Remove"
                    confirm={a.pubkey === me ? "Remove yourself?" : "Remove?"}
                    onConfirm={() => void act("admins.remove", { pubkey: a.pubkey }, a.pubkey === me ? "You are no longer an admin. Reload to confirm." : "Admin removed.")}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </>
  );
}

// ------------------------------------------------------------ invites

function Invites({ config, act }: { config: AdminConfig; act: Act }) {
  const [label, setLabel] = useState("");
  const [days, setDays] = useState("7");
  const [created, setCreated] = useState<{ label: string; link: string | null; token: string | null } | null>(null);

  const create = (e: FormEvent) => {
    e.preventDefault();
    const d = Number(days);
    void act<{ link: string | null; token: string | null }>("invites.create", { label: label.trim() || undefined, days: d }).then((r) => {
      if (!r) return;
      setCreated({ label: label.trim(), link: r.link, token: r.token });
      setLabel("");
    });
  };

  return (
    <>
      <Section title="New invite">
        <form className="row" onSubmit={create}>
          <input placeholder="Who is it for? (shown as their name)" value={label} maxLength={64} onChange={(e) => setLabel(e.target.value)} />
          <label className="row nowrap small">
            expires in
            <input className="num" type="number" min={1} max={30} value={days} onChange={(e) => setDays(e.target.value)} />
            days
          </label>
          <button className="btn primary" disabled={!(Number(days) >= 1 && Number(days) <= 30)}>
            Create link
          </button>
        </form>
        {created && (
          <div className="invite-result">
            <p className="small">
              Link{created.label ? ` for ${created.label}` : ""}. It works once, and this is the only time it's shown: send it privately.
            </p>
            {created.link ? (
              <pre className="cmd wrap">
                {created.link}
                <CopyText text={created.link} />
              </pre>
            ) : (
              <p className="small">
                The worker has no chat page URL (Settings), so here is the invite code: <span className="mono">{created.token}</span> <CopyText text={created.token ?? ""} />
              </p>
            )}
          </div>
        )}
      </Section>

      <Section title={`Unused invites (${config.access.invites.length})`}>
        {config.access.invites.length === 0 && <p className="muted">None. Used and expired invites disappear on their own.</p>}
        <table className="admin-table">
          <tbody>
            {config.access.invites.map((i) => (
              <tr key={i.id}>
                <td>{i.label || <span className="muted">no name</span>}</td>
                <td className="muted small">created {when(i.createdAt)}</td>
                <td className="muted small">expires {when(i.expiresAt)}</td>
                <td className="actions">
                  <Confirm label="Revoke" confirm="Revoke?" onConfirm={() => void act("invites.revoke", { id: i.id }, "Invite revoked; the link no longer works.")} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </>
  );
}

// ------------------------------------------------------------ models

function Models({ link, act }: { link: AdminLink; act: Act }) {
  const [data, setData] = useState<{ error: string | null; models: AdminModel[] } | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await link.call("models.list"));
    } catch (e) {
      setData({ error: errText(e), models: [] });
    }
  }, [link]);
  useEffect(() => void load(), [load]);

  const change = (op: "models.expose" | "models.hide" | "models.setReasoning", args: Record<string, unknown>) => void act(op, args).then(() => void load());

  return (
    <Section title="Models" actions={<button className="icon-btn small" aria-label="Refresh" onClick={() => void load()}><IconRefresh /></button>}>
      <p className="muted small">Users see only the models that are on. Loading and downloading models stays in the engine on the worker machine.</p>
      {data?.error && <p className="error-text">Couldn't list the engine's models: {data.error}</p>}
      {!data && <p className="muted">Loading…</p>}
      <table className="admin-table">
        <thead>
          <tr>
            <th>On</th>
            <th>Model</th>
            <th>Context</th>
            <th title="For engines that don't say how reasoning is controlled">Reasoning control</th>
          </tr>
        </thead>
        <tbody>
          {data?.models.map((m) => (
            <tr key={m.id} className={m.chat ? "" : "muted"}>
              <td>
                <input
                  type="checkbox"
                  className="check"
                  checked={m.exposed}
                  aria-label={`Offer ${m.id}`}
                  onChange={(e) => change(e.target.checked ? "models.expose" : "models.hide", { id: m.id })}
                />
              </td>
              <td>
                <span className="mono small">{m.id}</span>
                {m.loaded && <span className="pill tiny">loaded</span>}
                {!m.chat && <span className="muted small"> (not a chat model)</span>}
                {!m.discovered && <span className="muted small"> (not reported by the engine)</span>}
              </td>
              <td className="small">{m.contextLength ? m.contextLength.toLocaleString() : "—"}</td>
              <td>
                <select value={m.reasoning ?? ""} onChange={(e) => change("models.setReasoning", { id: m.id, mode: e.target.value || null })}>
                  <option value="">engine default</option>
                  <option value="toggle">on/off</option>
                  <option value="effort">effort levels</option>
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

// ------------------------------------------------------------ settings

const LIMIT_FIELDS: { key: string; label: string; unit?: string }[] = [
  { key: "maxTokens", label: "Largest answer", unit: "tokens" },
  { key: "requestTimeoutSec", label: "Request time limit", unit: "s" },
  { key: "inactivityTimeoutSec", label: "Stop after silence", unit: "s" },
  { key: "maxConcurrent", label: "Requests at once (all users)" },
  { key: "perUserConcurrent", label: "Requests at once (per user)" },
  { key: "requestsPerMinute", label: "Requests per minute (per user)" },
  { key: "publicRequestsPerMinute", label: "Public: per minute" },
  { key: "publicRequestsPerDay", label: "Public: per day" },
  { key: "publicTotalRequestsPerMinute", label: "Public: per minute, all together" },
  { key: "publicMaxConcurrent", label: "Public: requests at once, all together" },
  { key: "maxMessages", label: "Messages per conversation" },
  { key: "maxRequestBytes", label: "Largest request", unit: "bytes" },
  { key: "maxResponseChars", label: "Longest answer", unit: "chars" },
  { key: "maxSystemPromptChars", label: "Longest system prompt", unit: "chars" },
  { key: "maxSchemaChars", label: "Largest JSON schema (0 = off)", unit: "chars" },
  { key: "heartbeatSec", label: "Heartbeat", unit: "s" },
];

function Settings({ config, act }: { config: AdminConfig; act: Act }) {
  const [name, setName] = useState(config.name);
  const [clientUrl, setClientUrl] = useState(config.clientUrl);
  const [limits, setLimits] = useState<Record<string, string>>(() => Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, String(config.limits[f.key] ?? "")])));
  const [relays, setRelays] = useState(config.relays.join("\n"));

  const changedLimits = Object.fromEntries(
    LIMIT_FIELDS.filter((f) => limits[f.key] !== String(config.limits[f.key] ?? "") && limits[f.key]!.trim() !== "").map((f) => [f.key, Number(limits[f.key])]),
  );
  const limitsValid = Object.values(changedLimits).every((v) => Number.isInteger(v) && v >= 0);
  const relayList = relays.split(/\s+/).filter(Boolean);
  const relaysChanged = relayList.join(" ") !== config.relays.join(" ");

  return (
    <>
      <Section title="Worker">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void act("worker.rename", { name: name.trim() }, "Renamed. New pairing links use this name.");
          }}
        >
          <label className="field grow">
            <span>Name (shown to users when they pair)</span>
            <input value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="btn" disabled={!name.trim() || name.trim() === config.name}>
            Save
          </button>
        </form>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void act("worker.setClientUrl", { url: clientUrl.trim() }, "Saved. Invite links now point there.");
          }}
        >
          <label className="field grow">
            <span>Chat page URL (used in invite links)</span>
            <input value={clientUrl} onChange={(e) => setClientUrl(e.target.value)} spellCheck={false} />
          </label>
          <button className="btn" disabled={clientUrl.trim() === config.clientUrl}>
            Save
          </button>
        </form>
        <p className="muted small">
          Engine: {config.provider.kind} at <span className="mono">{config.provider.baseUrl}</span>. The engine, its API key and the worker's key can only be changed on the
          worker machine.
        </p>
      </Section>

      <Section title="Limits">
        <div className="limits-grid">
          {LIMIT_FIELDS.map((f) => (
            <label key={f.key} className="field">
              <span>
                {f.label}
                {f.unit ? ` (${f.unit})` : ""}
              </span>
              <input type="number" min={0} value={limits[f.key]} onChange={(e) => setLimits({ ...limits, [f.key]: e.target.value })} />
            </label>
          ))}
        </div>
        <div className="row end">
          <button className="btn" disabled={!Object.keys(changedLimits).length} onClick={() => setLimits(Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, String(config.limits[f.key] ?? "")])))}>
            Undo
          </button>
          <button className="btn primary" disabled={!Object.keys(changedLimits).length || !limitsValid} onClick={() => void act("limits.set", { values: changedLimits }, "Limits saved. They apply to new requests.")}>
            Save limits
          </button>
        </div>
      </Section>

      <Section title="Monitoring">
        <label className="row nowrap">
          <input type="checkbox" className="check" checked={config.monitoring.host} onChange={(e) => void act("monitoring.set", { host: e.target.checked }, e.target.checked ? "Users can now see this machine's memory use." : "Machine stats are no longer shared.")} />
          Share this machine's memory use with users (context indicator)
        </label>
        <label className="row nowrap">
          <input
            type="checkbox"
            className="check"
            checked={config.monitoring.engineMetrics}
            onChange={(e) => void act<{ restartNeeded: boolean }>("monitoring.set", { engineMetrics: e.target.checked }, (r) => (r.restartNeeded ? "Saved. Restart the worker to apply it." : "Saved."))}
          />
          Read engine metrics (vLLM only)
        </label>
      </Section>

      <Section title="Relays">
        <p className="muted small">One per line. Applies when the worker restarts. Users with an older relay list need a new pairing link if none of their relays remain.</p>
        <textarea rows={4} value={relays} onChange={(e) => setRelays(e.target.value)} spellCheck={false} />
        <div className="row end">
          <button className="btn primary" disabled={!relaysChanged || !relayList.length} onClick={() => void act("relays.set", { relays: relayList }, "Saved. Restart the worker (Overview) to use the new relays.")}>
            Save relays
          </button>
        </div>
      </Section>
    </>
  );
}

// ------------------------------------------------------------ log

function Log({ link }: { link: AdminLink }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setLines((await link.call<{ lines: string[] }>("log.tail", { lines: 300 })).lines);
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, [link]);
  useEffect(() => void load(), [load]);
  return (
    <Section title="Recent log" actions={<button className="icon-btn small" aria-label="Refresh" onClick={() => void load()}><IconRefresh /></button>}>
      <p className="muted small">Since the worker last started. It never contains prompts, answers or keys.</p>
      {error && <p className="error-text">{error}</p>}
      <pre className="log">{lines ? [...lines].reverse().join("\n") || "Empty." : "Loading…"}</pre>
    </Section>
  );
}
