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
  what is missing. It uses your own SSH setup and asks for no password, so a key must work already. The first time, it shows the
  computer's key for you to check; keys you trust are kept in Pi's data folder, not in your `~/.ssh/known_hosts`. With Tailscale,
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
Pi. The desktop app runs `pi-env agent`, the program that makes a computer a machine at Radius, with the remote Pi as
its gateway, through the same tunnel as its page. The remote Pi adds this computer to its **Machines** list
(`vikash.always-on.machine`) so sessions there can run tools, terminals and Files on it, with your login shell's
environment, while the desktop app is open. Revoking the computer on the remote Pi disconnects it and removes its
machine. Both Pis need this plugin at 0.8.1 or later for it.

A machine deleted on the remote Pi stays deleted, though its computer stays paired. **Add it back** beside that computer
in the remote Pi's **Always-on Pi** settings makes it again.

## Port forwards

A dev server on the remote Pi's computer opens on yours. Forward its port as in any Pi: an agent there does it with its
port forward tools, or you do in the remote Pi's **Global → Settings → Port forwards**. It opens at the same port here:
port 5173 there is `http://localhost:5173` on each paired computer, over Tailcat and Tailscale alike.

A computer shared as a machine forwards its ports the same way: a dev server an agent of the remote Pi runs on your Mac
opens at `http://localhost:5173` on your other paired computers too. On the Mac itself that address is the dev server's
own.

- It opens as soon as it is forwarded, while your computer is connected to the remote, and closes with it.
- Both Pis need this plugin at 0.8.0 or later.
- A computer's own forwards are kept on it by its `pi-env agent`, as a Radius machine's are, and carry HTTP and
  WebSockets. They close while it is away and open again as it comes back.
- A port forwards from one machine at a time, as every forward of it would open at the same address.
- A port something else uses on your computer can't open there until it is free.
- Forwards are never public, and never the remote Pi's own port.
- While a computer is paired with a Pi, this plugin carries the forwards of that Pi's **This device**, and the Radius
  plugin's are not listed there. Those of its Radius machines stay the Radius plugin's.

## Security

- A pairing code is a secret. With your Mac's key it makes its holder an owner of the remote Pi. Your Mac keeps it in
  Pi's secrets; the remote keeps only a hash of its token.
- A paired computer signs in to the remote Pi as itself, through Pi Roam's own sign-ins for relays
  (`RelayedIdentities`), as Radius does. Its sign-ins count only from that computer, show there as "Paired computer", and
  end when it is revoked. Only the app of the user who paired it can start one: another program or user of that computer
  that opens its port gets no sign-in. A computer whose plugin is older than 0.8.0 still signs in by an owner link.
- Only the paired computers can reach ports 80/81 (enforced by Tailcat allowlist or Tailscale `WhoIs` peer nodekey
  verification, plus per-client tokens). With Tailscale HTTPS on port 443, access is restricted to your tailnet and
  guarded by Pi Roam's own authentication.
- Through the gate (81) the paired computers also reach the ports forwarded now, and no others. As with `ssh -L`, any
  program on a paired computer can open a port forwarded to it.
- A computer shared as a machine runs its `pi-env agent` with a grant of its own, good for the agent's connections and
  nothing else, kept in its Pi's data folder (`always-on/agents`). It ends as the computer is revoked.
- Only owners can change these settings.

## How it behaves

- Stopping the entry from the app disconnects it for 30 seconds. The remote Pi keeps running. Restarting it is refused.
- While the remote can't be reached the entry shows as starting.
- The links end with this Pi's server: with the Mac's Pi stopped the entry is gone, and the remote's agents go on.
- It relies on how the desktop app finds this computer's Pis (their folders and sockets), which Pi Roam doesn't document
  as an API. An update of Pi Roam may break the entry in the list.

## Work on it

The server code follows Pi Roam's Radius plugin (`plugins/radius` of `@earendil-works/pi-roam`): a file named as one of
its files does the same here, except where its head says otherwise. `links-store.ts` and `store.ts` keep the names of the objects that held their data first:
a stored document belongs to its object's name, so renaming one loses every pairing.

The plugin has no npm dependencies. Pi Roam runs `npm install` for any plugin with a `package.json`, so the development
one is kept as `package.dev.json`. In a clone, copy it to `package.json` (ignored by git) and `package-lock.dev.json` to
`package-lock.json`, then run `npm install --ignore-scripts`, `npm run check` and `npm test`.

The standalone Go `tsnet` helper lives in `tshelper/`. Build and install it locally for development with
`npm run ts-helper` (or set `ALWAYS_ON_TS_BIN=/path/to/always-on-ts`). Release tarballs are built by
`.github/workflows/release-ts-helper.yml` on `ts-helper-v*` tags.
