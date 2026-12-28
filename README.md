# Always-on Pi

Use a Pi that runs on another computer from the desktop app, over [tailcat](https://github.com/tailscale/tailcat) or
an embedded [Tailscale](https://tailscale.com) (`tsnet`) node, without Radius. The remote Pi shows in the app's list of
Pis. Its sessions and agents run on that computer, whether or not this one is on.

## Relays

Choose one relay or the other — and switch an existing connected remote between them at any time from Settings:

- **Tailcat:** lightweight peer-to-peer tunnel over Tailscale's public relays with no Tailscale account. Requires
  `brew install tailcat` on macOS (downloaded automatically on Linux).
- **Tailscale:** remote servers run a dedicated embedded Tailscale (`tsnet`) node (`always-on-ts`) with interactive
  browser sign-in. On the client (e.g. your Mac), if a local Tailscale client is already running it is detected and
  used automatically (no extra node on the client); otherwise the client falls back to its own embedded node.
  - Optional **Serve directly over Tailscale HTTPS** switch on the server Pi (off by default) exposes
    `https://<node>.<tailnet>.ts.net` on port 443 with automatic Tailscale Let's Encrypt certificates when MagicDNS +
    HTTPS are enabled on your tailnet, so any browser on your tailnet can open the remote Pi directly (Pi Roam sign-in
    is still required).
  - Switching an existing remote between Tailcat and Tailscale happens live over the authenticated gate: the new relay
    is prepared, signed in, and verified before cutting over in place (keeping the remote's name, port, and machine
    sharing setting) and stopping the previous relay.

## Set up

Install the plugin from Pi's Plugins tab, with this source:

```text
git:github.com/VikashLoomba/pi-roam-always-on
```

If using **Tailcat** on a Mac, also run `brew install tailcat`.

Then open **Always-on Pi** in Global's settings, choose **Tailcat** or **Tailscale**, and add the other computer in one
of two ways:

- **Over SSH (main path).** Type `user@host`. The plugin inspects the remote computer directly over SSH, shows any
  running Pis (including an already-running `vikash.always-on` plugin or provisioned Tailscale node), and installs only
  what is missing. It uses your own SSH setup and asks for no password, so a key must work already. With Tailscale,
  the remote Pi's interactive login link appears right in the setup view.
- **With a command (no-SSH fallback).** Run the shown [`setup.sh`](setup.sh) curl command on the other computer (with
  Tailscale, open the printed sign-in link) and paste the pairing code it prints.

Both paths converge on the same pairing flow in the remote plugin. A Pi that ran already keeps the way it starts; one
that setup starts also starts with the computer, where there is a systemd user session.

The other computer needs Linux (`x64` or `arm64`; `armv7` is also supported for tailcat) with `curl`, `git` and `tar`.
A Mac works too.

The remote Pi has its own sessions, settings and model sign-ins: sign in to a model there once.

## Share this computer as a machine

In **Global → Settings → Always-on Pi** on the desktop app, turn on **Share this computer as a machine** under a remote
Pi. The desktop app opens a reverse `pi-env` channel over the active tunnel (port 82), and the remote Pi adds this
computer to its **Machines** list (`vikash.always-on.machine`) so sessions there can run tools, terminals and Files on
it while the desktop app is open. Revoking the computer on the remote Pi disconnects it and removes its machine.

## Security

- A pairing code is a secret. With your Mac's key it makes its holder an owner of the remote Pi. Your Mac keeps it in
  Pi's secrets; the remote keeps only a hash of its token.
- Only the paired computers can reach ports 80/81/82 (enforced by Tailcat allowlist or Tailscale `WhoIs` peer nodekey
  verification, plus per-client tokens). With Tailscale HTTPS on port 443, access is restricted to your tailnet and
  guarded by Pi Roam's own authentication.
- Only owners can change these settings.

## How it behaves

- Stopping the entry from the app disconnects it for 30 seconds. The remote Pi keeps running. Restarting it is refused.
- While the remote can't be reached the entry shows as starting.
- The links end with this Pi's server: with the Mac's Pi stopped the entry is gone, and the remote's agents go on.
- It relies on how the desktop app finds this computer's Pis (their folders and sockets), which Pi Roam doesn't document
  as an API. An update of Pi Roam may break the entry in the list.

## Work on it

The plugin has no npm dependencies. Pi Roam runs `npm install` for any plugin with a `package.json`, so the development
one is kept as `package.dev.json`. In a clone, copy it to `package.json` (ignored by git) and `package-lock.dev.json` to
`package-lock.json`, then run `npm install --ignore-scripts`, `npm run check` and `npm test`.

The standalone Go `tsnet` helper lives in `tshelper/`. Build and install it locally for development with
`npm run ts-helper` (or set `ALWAYS_ON_TS_BIN=/path/to/always-on-ts`). Release tarballs are built by
`.github/workflows/release-ts-helper.yml` on `ts-helper-v*` tags.
