# Changelog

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
