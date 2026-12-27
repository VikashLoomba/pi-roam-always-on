# Always-on Pi

Use a Pi that runs on another computer from the desktop app, over [tailcat](https://github.com/tailscale/tailcat),
without Radius. The remote Pi shows in the app's list of Pis. Its sessions and agents run on that computer, whether or
not this one is on.

## Set up

On your Mac, run `brew install tailcat`. Then install the plugin from Pi's Plugins tab, with this source:

```text
git:github.com/VikashLoomba/pi-roam-always-on
```

Then open **Always-on Pi** in Global's settings and add the other computer, in one of two ways:

- **Over SSH.** Type `user@host`. The plugin shows the Pis there; choose one, or let it start one. It uses your own SSH
  setup and asks for no password, so a key must work already.
- **With a command.** Run the shown command on the other computer and paste the pairing code it prints.

Both run [`setup.sh`](setup.sh) there. It installs Pi Roam if it is missing, starts a Pi or takes a running one,
installs this plugin in it, and lets your Mac in. The plugin there downloads its own tailcat (a pinned release, checked
by its SHA-256) and makes its own keys. A Pi that ran already keeps
the way it starts; one that setup starts also starts with the computer, where there is a systemd user session.

The other computer needs Linux (x64, arm64 or armv7) with `curl`, `git` and `tar`. A Mac works too once tailcat is
installed there with Homebrew.

The remote Pi has its own sessions, settings and model sign-ins: sign in to a model there once.

## Share this computer as a machine

In **Global → Settings → Always-on Pi** on the desktop app, turn on **Share this computer as a machine** under a remote
Pi. The desktop app opens a reverse `pi-env` channel over the existing tailcat tunnel (port 82), and the remote Pi adds
this computer to its **Machines** list (`vikash.always-on.machine`) so sessions there can run tools, terminals and
Files on it while the desktop app is open. Revoking the computer on the remote Pi disconnects it and removes its
machine.

## Security

- A pairing code is a secret. With your Mac's key it makes its holder an owner of the remote Pi. Your Mac keeps it in
  Pi's secrets; the remote keeps only a hash of its token.
- Only the Macs let in can connect. Each has its own token; revoke one in the remote Pi's own **Always-on Pi** settings.
- Only owners can change these settings.
- tailcat meets through Tailscale's public, rate-limited relays, and goes direct when it can. Traffic is encrypted end
  to end either way.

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

`setup.sh` travels in the plugin as `script.ts`: run `npm run script` after changing it.
