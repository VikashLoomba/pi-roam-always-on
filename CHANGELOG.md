# Changelog

## [0.8.1]

- What failed is said in plain words with the details behind **Details**, as the Radius plugin says it, where the
  settings showed raw errors: the remotes' links, tailcat, the Tailscale node, relay switches and setups. Failures
  nobody waits for go to the server's log as Pi Roam's own do (`reportError`).
- Setting a computer up over SSH goes through pi-env's own SSH connection, as Pi Roam's SSH hosts do. A computer's key is
  trusted in a list of the plugin's own at first contact, and nothing is written to your `~/.ssh/known_hosts`; a changed
  key is trusted only with **Trust the new key**, both fingerprints shown; computers behind a jump host in your SSH config work at first contact too.
- A shared computer's `pi-env agent` connects to the remote Pi's own server (`Http`'s `sockets`, as the terminals
  plugin's), through its page's port with the marks the page has, in place of a server of the plugin's own on port 82;
  so does a browser's WebSocket to a forwarded port. **Both Pis need 0.8.1 for a shared computer**: beside a 0.8.0 one
  the rest works and the computer shows as failed.
- An agent a crashed Pi left is stopped as Pi Roam's SSH plugin stops its own (`stale.ts`).

## [0.8.0]

- Port forwards for a remote Pi, in Pi Roam's own **Port forwards** settings and agent tools: this plugin carries the
  forwards of the remote's **This device** (`ForwardCarriers`) while a computer is paired with it, as the Radius plugin
  does over its relay. A forwarded port opens at the same port of `localhost` on the paired computers, over either relay.
- A computer shared as a machine runs `pi-env agent`, as a Radius machine does, enrolled at the remote Pi in place of
  Radius; it ran a `pi-env serve` for each stream over a tunnel of the plugin's own before. Commands there get the login
  shell's environment, and a computer that slept reconnects by the agent's own heartbeat. Both Pis need 0.8.0 for it.
- The ports of a computer shared as a machine forward too, to the other paired computers, as a Radius machine's do: its
  agent keeps the forwards.
- A shared computer's machine deleted on the remote Pi stays deleted until **Add it back** in the settings there, as a
  Radius machine; it came back at the computer's next connect before.
- A shared computer's machine is unavailable once connecting to it failed, as a Radius machine, no longer as soon as the
  computer disconnects; it is available again as the computer comes back.
- A paired computer signs in to the remote Pi as itself (`RelayedIdentities`, `SignInProviders`), as the Radius plugin
  does, in place of a one-time owner link: its sign-ins count only from that computer, and revoking it ends them. The
  app signs in again by itself once after the update.
- `setup.sh` and the setup over SSH let a computer in with the plugin's own commands (`always-on-pair`,
  `always-on-status`), as `pi-roam login` signs in to Radius, in place of files the plugin watched for. They update a
  remote older than 0.8.0 first; a desktop older than that can't set up a remote of 0.8.0.
- A paired computer's machine says in its Settings why it couldn't be reached.
- The server code is laid out as the Radius plugin's: its machine files are the same, and what one class ran (tunnels,
  sharing, remotes, setup, relay switches) is an object each. Pairings and settings stay as they are.
- The desktop holds one connection to the remote, told at once of its forwards, port and version, as the Radius plugin
  holds its own link; it asked anew every 10 seconds before. A remote older than 0.8.0 is still asked.
- A Pi that stops or restarts ends its links before its tunnel, and a computer that lost its link opens a new tunnel for
  each try, as the Radius plugin does.
- Fixed a remote that could stay unreachable for minutes after a disconnect and reconnect over Tailcat: the old tailcat
  lived on while a connection was open, beside the new one with the same key.

## [0.7.1]

- Fixed local Tailscale detection on macOS when running inside `Pi.app`: replaced the 15-second CLI polling loop
  with Tailscale's direct LocalAPI (`5ms` HTTP status + event-driven `/localapi/v0/watch-ipn-bus` push stream, zero
  subprocesses), awaited initial detection during startup so the UI never flashes "Sign in to Tailscale", and set
  `TERM`/`SHLVL` on the CLI fallback so `/Applications/Tailscale.app/Contents/MacOS/Tailscale` never attempts to launch
  a duplicate GUI instance.
- Cleaned up the Always-on Pi settings pane: removed the stray Local Tailscale row from the bottom Embedded Tailscale
  section, hid the Embedded Tailscale section on client-only Pis unless an embedded node or server sharing is active,
  and added a one-click "Recheck local Tailscale" action when no local client is running.

## [0.7.0]

- Refactored SSH provisioning (`ssh.ts`) into a first-class TypeScript flow (`inspectRemote` and `provisionRemote`)
  that parses `status.json` as real JSON and runs focused SSH steps directly instead of piping an embedded `setup.sh`.
- Stripped `setup.sh` down to the standalone curl fallback for machines without SSH, and removed `script.ts` /
  `build-script.mjs`.

## [0.6.0]

- Direct tailnet HTTPS (`:443` over MagicDNS) is now **opt-in** (off by default via **Serve directly over Tailscale
  HTTPS** in the server's settings) and only enables when the tailnet permits both MagicDNS and HTTPS certificates.
- Over SSH detection (`setup.sh --list`) now detects when `vikash.always-on` is already running on a remote Pi and
  whether a Tailscale node is already provisioned there, showing it in the Pi picker and connecting directly to the
  existing node without unnecessarily reloading the plugin.

## [0.5.0]

- Automatically detect and use a locally running system Tailscale client (e.g. Tailscale.app on macOS or `tailscaled` on
  Linux) on the client computer when connecting to remote Tailscale Pis, avoiding a second embedded Tailscale node on
  the desktop client while remote servers keep their own dedicated embedded `tsnet` node.
- Automatic fallback to the embedded `always-on-ts` node when no local Tailscale client is running.
- One-click **Use local Tailscale** migration button on existing embedded-mode Tailscale remotes.

## [0.4.0]

- New **Tailscale** relay option powered by a standalone Go `tsnet` helper (`tshelper/` → `always-on-ts`):
  - Runs an embedded userspace Tailscale node on both the remote Pi and the desktop app (separate from any system Tailscale client) with interactive browser sign-in.
  - Serves direct tailnet-only HTTPS (`https://<node>.<tailnet>.ts.net`) on port 443 with automatic Tailscale Let's Encrypt certificates and Pi Roam `Http` host admission, alongside the desktop app's page/gate/agent ports (80/81/82).
  - Selectable **Tailcat | Tailscale** relay in **Add a remote Pi** (both Over SSH and With a command) and in **This Pi's sharing relay**.
  - Live **Switch to Tailscale** / **Switch to Tailcat** on existing connected remotes over the authenticated gate: prepares and verifies the new relay (including interactive sign-in) before cutting over in-place and stopping the previous relay.

## [0.3.0]

- Share the paired desktop computer back to the always-on Pi as a machine (`vikash.always-on.machine`, implementing `pi.environments.machine`) over the existing tailcat tunnel.
- Per-remote **Share this computer as a machine** switch in Settings.

## [0.2.0]

- Settings for the remotes: add one over SSH, or with a command and a pairing code; disconnect, remove, revoke.
- `setup.sh` sets a computer up: Pi Roam, the plugin, tailcat, the pairing.
- The two Pis may use different ports.
- Each computer let in has its own token. Pairings are kept in Pi's secrets.
- The settings file of 0.1.0 is no longer read: pair again.

## [0.1.0]

- A Pi on another computer over tailcat, listed in the desktop app.
