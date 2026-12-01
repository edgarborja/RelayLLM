# Remote administration

A second page, next to the chat on GitHub Pages at `…/RelayLLM/admin/`, manages a worker from anywhere over the same encrypted Nostr transport.

## Who can use it

An admin is an npub the owner promotes **on the worker machine**:

```
relayllm admin add npub1… [--label NAME]
relayllm admin                 # list admins, and print the admin page URL
relayllm admin remove npub1… [--revoke-invites]
```

* With no admins configured, remote administration is off.
* Admins can only be added with the CLI. The admin page can remove admins, including yourself, but can't add any, so a stolen admin key can't appoint more admins.
* Being an admin and being a chat user are separate. An admin needn't be on the chat allowlist, and chat users get `unauthorized` for every admin request.
* The worker's own key (nsec) never leaves the Keychain. A leaked admin key can be removed with `relayllm admin remove`: nobody needs to re-pair, and the key can't pose as the worker or decrypt earlier chats. Its changes stay in place, so the command lists what to check (chat page URL, relays, access mode, users added since), and `--revoke-invites` cancels every unused invite.

## Getting there

In the chat, open the worker menu (the server icon at the top). Workers your identity administers have a gear next to their name, which opens `admin/?worker=<npub>`. The admin page links back to the chat.

The admin page uses the same identity as the chat in that browser. A device identity opens automatically; an older password identity asks for its password. The relays come from the worker's entry in the chat, or the defaults if it isn't there. Admin code is a separate bundle: the chat page doesn't load it.

## What it can do

| Tab | Read | Change |
|---|---|---|
| Overview | AI engine reachability; running time; relay states and errors; requests being generated (user, model, state, time, estimated tokens) | reconnect relays that aren't connected; stop any request; restart the worker |
| Users | users, pending access requests, admins, access mode | add (npub + name), rename, remove (also stops their requests); approve or deny requests; private/public; remove admins |
| Invites | unused invites: name, created, expires (the links can't be shown again, only a hash is kept) | create a link (name, 1–30 days); revoke |
| Models | every model the engine reports, with context size, loaded state and which are on | turn models on/off; reasoning control (engine default / on-off / effort levels) |
| Settings | engine kind and URL | worker name, chat page URL, limits, machine-stats sharing, engine metrics, relays |
| Log | the worker's last 300 log lines since it started (never prompts, answers or keys) | — |

**Restart:**
* Under launchd (`relayllm service launchd --install`) or systemd, the worker exits and the service manager starts it again.
* When it was started by hand (`relayllm start`), it starts a copy of itself that writes to the same log, then exits.

**Relay changes:**
* They are saved and apply at the next restart; the Overview tab says when a restart is pending.
* A relay list is refused unless it keeps at least one relay that is connected right now.
* New relays must be public `wss://` addresses; relays already configured are kept as they are. Add a local or `ws://` relay with the CLI.

**Chat page URL:** a plain public `https://` address, without a user name, `?` or `#`. Invite links point there, so changes are logged at WARN with the old and new URL.

**Limits** have upper bounds (for example 24 hours for time limits), the same as in the config file.

**Never remote** (CLI only, on the machine): the engine kind and URL, `allowRemoteEndpoint`, the engine API key, the worker key (rotate/import), key storage, and anything involving the shell, files, or downloading, loading or unloading models.

## Protocol

| Direction | Message |
|---|---|
| Client → worker | `admin.request {op, args}` |
| Worker → client | `admin.result {re, op, data}`, or `server.error` |

* `op` is one of `ADMIN_OPS` in `packages/protocol/src/messages.ts`. The worker validates `args` per operation (`apps/worker/src/admin.ts`).
* Every change is checked against the config schema before it's saved, so the page can write nothing the config file couldn't hold. Changes go through the same file the CLI edits.
* Each change is logged as `admin <op> admin=<label>`.
* Admin requests have their own rate limit (120/min) and don't count against chat limits.
* The chat page sends `admin.hello` once per connection to decide whether to show the gear. Older workers answer `invalid_request`, and non-admins get `unauthorized`; in both cases the gear stays hidden.
