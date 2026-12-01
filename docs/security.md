# Security model

## What is protected

| Property | Mechanism |
|---|---|
| Confidentiality from relays | NIP-44 v2 (ChaCha20 + HMAC-SHA256, padded) to the recipient's key |
| Sender authentication and integrity | Schnorr-signed inner event, verified after decryption; the outer wrap is also verified |
| Recipient binding | The inner event's `p` tag must equal the key it was received on, so a captured message can't be re-wrapped to another worker |
| Replay | Inner event ids are remembered for the freshness window (`created_at` within −180 s / +90 s). Events created before the worker started are rejected. Chat ids are de-duplicated. |
| Expiry | Application `exp`, plus NIP-40 `expiration` on the wrap |
| Authorization | Enforced on the worker for every request, using the cryptographic sender. Private mode (allowlist) is the default. |
| Resource limits | Per-user rate limits, global and per-user concurrency limits, request/response size caps, `max_tokens` cap, request timeout, bounded reassembly, a public-mode daily quota |

## What the worker refuses to do

The gateway is an inference gateway, not a proxy:

* The only provider HTTP calls are `GET {base}/models`, `POST {base}/chat/completions`, and the engine's fixed, read-only metadata endpoints:
  * LM Studio: `/api/v1/models`, `/api/v0/models`.
  * Ollama: `/api/tags`, `/api/version`, `/api/ps`, `POST /api/show` with an exposed model id, and `POST /api/chat` for inference.
  * vLLM: `/metrics`, only with `monitoring.engineMetrics`; only an allowlist of samples is parsed.
* The provider base URL comes from local config only. By default it must be loopback. Redirects are refused.
* Requests are rebuilt from allowlisted fields: `model`, `messages[role, content]`, `temperature`, `top_p`, `max_tokens`, `reasoning` (a fixed set, and only values the model supports), and `responseFormat` (a bounded JSON schema, see below). Tools, functions, extra roles and unknown fields are rejected by the schema.
* A model must be explicitly exposed (`relayllm models enable`).
* No shell, filesystem, model management, MCP, or agent features exist in the code.
* JSON schemas for structured output are size-, depth- and repetition-limited, may not reference anything outside themselves, and are the only part of a request passed to the engine beyond messages and generation parameters. The engine compiles them, so this is some added attack surface; `maxSchemaChars: 0` turns it off.
* System prompts are ordinary model input. They may only lead the conversation and are size-capped (`limits.maxSystemPromptChars`). They can't change access, models, limits or the provider. The worker owner chooses how they're delivered to the engine. A prompt can still steer the model's answers, as any user message can, so it is not a security boundary for what the model *says*.

## Remote administration

* Admin requests are answered only for npubs added with `relayllm admin add` on the worker machine. There's no remote way to add an admin.
* With no admins, the admin protocol is off. Strangers and chat users get `unauthorized`, with the same rate limits as other refused requests.
* An admin can change users, invites, models, limits, monitoring and relays, stop requests, and restart the worker. Treat an admin key like the worker's own config file.
* An admin can't change the engine URL, the API key, the worker key, or anything outside the config; there is no shell, file or model-management operation.
* Every change is validated against the config schema, which also caps every limit, and logged. Changes to the chat page URL and the relays are logged at WARN with the old and new values.
* Relays added remotely must be public `wss://` addresses, so an admin key can't make the worker send requests to hosts on its own network. The chat page URL must be a plain public `https://` address.
* A leaked admin key is removed with `relayllm admin remove`. The worker key and users' pairings are unaffected, but the admin's changes stay: the command lists what to check (chat page URL, relays, access mode, users added since), and `--revoke-invites` cancels every unused invite.
* The admin page uses the browser's chat identity. With a device identity, anyone who can use that browser profile can also administer the worker; prefer a password identity, or a separate browser profile, for an admin key.

## Metrics

* `metrics.get` is answered only to users on the allowlist. Unknown users and anonymous public-mode users get `unauthorized`. A model must be one exposed to the caller.
* The response is a fixed, schema-validated set of numbers and short labels:
  * model state and context sizes;
  * model memory and size;
  * optional vLLM KV-cache and queue counts;
  * optional machine RAM, swap and memory pressure.
* Engine responses are never forwarded. Labels are truncated to printable ASCII.
* **Machine monitoring is off by default** (`relayllm monitoring on`). When it's on:
  * the worker reads `os` totals, `/proc/meminfo` and `/proc/pressure/memory` on Linux, or two fixed commands on macOS (`/usr/bin/vm_stat` and `/usr/sbin/sysctl -n` with fixed keys; absolute paths, no shell);
  * no client input reaches them;
  * process lists, paths, environment variables and hostnames are never collected.
* Sampling happens only when an authorized client asks: it polls while its panel is open. Samples are cached for half the refresh interval, and metrics requests have their own rate limit.
* Exposing memory figures tells authorized users roughly how loaded your machine is. That's why this is opt-in.

## Metadata visible to relays

Relays (and anyone watching them) can see:

* **Recipient pubkeys.** Requests are tagged with the worker's npub, and responses with the client's per-session key. A relay can therefore tell that *some* sessions talk to this worker, but it doesn't learn your long-term identity from tags.
* **Timing and sizes.** When you chat, roughly how long answers are (NIP-44 padding hides exact sizes), and the event rate during streaming (~4 events/s).
* **Your IP address**, as the WebSocket client of the relay. Likewise the worker machine's IP. Use a VPN or Tor at the network layer if that matters to you.
* **NIP-42 AUTH.** The worker authenticates with its own key; the client uses its session key.

Relays cannot see prompts, responses, model names, your identity, or the worker's configuration.

## Keys and secrets

* **Worker key:** stored in the macOS Keychain, or in an owner-only `0600` file under `~/.relayllm/secrets` (Linux, or by choice). It is never logged or published. Rotating it (`relayllm identity rotate`) changes the npub, so every device must be paired again; the old key is deleted.
* **Provider API key:** stored in the same secret store and sent only to the configured loopback endpoint.
* **Browser identity:** new identities are created without a password. The key is encrypted with a non-extractable AES-256-GCM key that the browser generates and keeps in IndexedDB, and it unlocks automatically. Identities created before this keep their NIP-49 `ncryptsec` (scrypt with N=2^16, then XChaCha20-Poly1305) under a password. NIP-07 users keep the key in their extension. Private keys never appear in URLs.
* **Opening a pairing link** for your first worker, or for one you already have, applies it without asking. A link to a *new* worker when you already have one opens the "Add a worker" dialog first, since it could be a look-alike of a worker you use. A link never renames a known worker or removes its relays; it can only add relays. Relays in a link must be `wss://` (plain `ws://` is accepted only while the page runs on localhost). Only open links from the worker's owner.
* **Pairing links** contain only the worker npub, relays, display name, and an optional single-use invite. The invite is in the URL fragment, so it isn't sent to the static host. It expires (7 days by default) and only a SHA-256 hash is stored on the worker.

## Browser storage threat model

Conversations (including each one's system prompt), saved system prompts, the default prompt, and the worker list are encrypted in IndexedDB with AES-256-GCM, bound to their record id. Older versions kept one global system prompt in plaintext `localStorage`. It is moved into the encrypted store, and removed from `localStorage`, the first time the identity is unlocked. The key is a random data key, stored NIP-44-encrypted to your own pubkey, and only an unlocked identity can recover it.

Protected against: copies of the stored records alone; other identities using the same browser. A password identity is also protected against someone copying the whole browser profile while the app is locked; a device identity is not, because the browser can always open it.

Not protected against: malware or a malicious extension running while the app is unlocked; a compromised static host serving modified JavaScript (pin your own deployment); anyone who can use your browser profile (device identity) or knows your password and has the profile (password identity). Timestamps and record counts are not encrypted. Clearing site data deletes everything, and nothing is backed up anywhere.

## Rendering untrusted model output

Markdown is rendered without raw HTML. Links are sanitized and open with `noopener noreferrer`. Images are **not loaded**: they show as links, because a prompt-injected reply could otherwise exfiltrate conversation text through an image URL. A strict Content-Security-Policy blocks inline and remote scripts and remote images, and limits network access to WebSocket relays.

## Residual risks and limitations

* **Unauthorized traffic still costs work.** Anyone can send events tagged to the worker. Each costs one signature check, one ECDH, and one decryption before authorization. Relays' own rate limits are the main defense against floods.
* **Access requests can be spammed.** The pending list holds at most 50 entries, and new requests push out the oldest. Prefer invite links: a request with a valid invite is checked before the budget strangers share, so a flood can't make invitations fail.
* **The replay cache is bounded** at 100k ids per table. Users' and admins' ids are kept in a table strangers can't fill, so a flood from throwaway keys can't evict them and re-open a replay.
* **Multi-event messages** are reassembled only from users and admins (in public mode, from anyone), with at most 128 messages and 16 MB held across all senders. The browser reassembles only its worker's messages.
* **Clock skew** beyond about 90 s makes the worker silently drop requests.
* **Public mode** lets anyone use your GPU within the configured quotas. Per-user quotas mean little because new keys are free, so public users together are also limited (`publicTotalRequestsPerMinute`, `publicMaxConcurrent`, and a cap on how many keys the daily quota tracks). Only enable it deliberately.
* **The relay operator** can drop, delay, or reorder events (denial of service). They cannot forge or read them.
* **Forward secrecy:** NIP-44 has none. If an attacker records relay traffic and the worker key leaks later, they can decrypt the requests sent to the worker. Requests include the conversation context, so that typically means earlier answers too. Responses alone are encrypted to short-lived session keys. Rotate the worker key if you suspect a compromise.
* This code has not had an independent security audit.
