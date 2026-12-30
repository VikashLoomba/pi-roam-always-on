#!/bin/sh
# Standalone curl fallback for setting up an always-on Pi without SSH:
# installs Pi Roam if missing, takes a running Pi (or starts one), installs the always-on plugin if missing,
# lets the other computer in with the plugin's command, and prints the pairing code.
#
#   curl -fsSL https://raw.githubusercontent.com/VikashLoomba/pi-roam-always-on/main/setup.sh | sh -s -- --allow <key>
#
# The plugin's "With a command" tab shows this command with your client key filled in.
# The pairing code is a secret: with your client key, it makes its holder an owner of this Pi.

set -eu

SOURCE=${ALWAYS_ON_SOURCE:-git:github.com/VikashLoomba/pi-roam-always-on}
INSTALLER=https://pi.dev/roam/install.sh
PLUGIN=vikash.always-on

usage() {
	cat <<'EOF'
Usage: setup.sh --allow <key> [--relay <tailcat|tailscale>] [--name <text>] [--pi <name>] [--port <n>] [--ts-hostname <name>] [--no-boot]

  --allow        the key of the computer to let in, as its always-on plugin shows it (nodekey:...)
  --relay        which relay to use: tailcat (default) or tailscale
  --name         what to call that computer here
  --pi           the Pi to use; made when there is none of that name (default: the one that runs, else "default")
  --port         the port for a Pi this starts
  --ts-hostname  requested Tailscale node hostname when using --relay tailscale
  --no-boot      don't start a Pi this started when this computer starts; one that ran already is left as it is
EOF
}

say() { printf '%s\n' "always-on: $*" >&2; }
die() {
	say "$*"
	exit 1
}
need() { [ "$1" -ge 2 ] || die "$2 needs a value"; }

main() {
	allow='' relay=tailcat label='' pi='' port='' ts_hostname='' boot=1 started=0
	while [ $# -gt 0 ]; do
		case "$1" in
			--allow) need $# "$1"; allow=$2; shift 2 ;;
			--relay) need $# "$1"; relay=$2; shift 2 ;;
			--name) need $# "$1"; label=$2; shift 2 ;;
			--pi) need $# "$1"; pi=$2; shift 2 ;;
			--port) need $# "$1"; port=$2; shift 2 ;;
			--ts-hostname) need $# "$1"; ts_hostname=$2; shift 2 ;;
			--no-boot) boot=0; shift ;;
			-h | --help) usage; exit 0 ;;
			*) usage >&2; die "unknown option $1" ;;
		esac
	done

	PATH="$HOME/.local/bin:$PATH"
	export PATH
	find_roam

	printf '%s\n' "$allow" | grep -Eq '^nodekey:[0-9a-f]{64}$' || die "--allow needs a key like nodekey:<64 hex digits>"
	case "$relay" in tailcat | tailscale) ;; *) die "--relay takes tailcat or tailscale" ;; esac
	case "$pi" in *[!a-z0-9-]* | -*) die "--pi takes lowercase letters, digits and dashes" ;; esac
	case "$port" in *[!0-9]*) die "--port takes a number" ;; esac
	case "$ts_hostname" in *[!a-z0-9-]* | -*) die "--ts-hostname takes lowercase letters, digits and dashes" ;; esac
	label=$(printf '%s' "$label" | tr -cd 'A-Za-z0-9 ._-' | cut -c1-60)

	install_roam
	choose_pi
	start_pi
	install_plugin
	pair
	if [ "$boot" = 1 ] && [ "$started" = 1 ]; then start_at_boot; fi

	say "done. Paste this pairing code into the always-on plugin on the other computer. Keep it secret."
	printf 'pairing-code %s\n' "$code"
}

find_roam() {
	if command -v pi-roam >/dev/null 2>&1; then return; fi
	bin=$(ps -u "$(id -u)" -o args= 2>/dev/null | sed -n 's#^\(/[^ ]*\)/node /[^ ]*/pi-roam/dist/supervisor\.js .*#\1#p' | head -n 1)
	if [ -z "$bin" ] || [ ! -x "$bin/pi-roam" ]; then
		bin=$("${SHELL:-/bin/sh}" -lic 'command -v pi-roam' </dev/null 2>/dev/null | sed -n 's#^\(/.*\)/pi-roam$#\1#p' | tail -n 1)
	fi
	if [ -n "$bin" ] && [ -x "$bin/pi-roam" ]; then PATH="$bin:$PATH"; fi
}

install_roam() {
	if command -v pi-roam >/dev/null 2>&1; then return; fi
	say "installing Pi Roam from $INSTALLER"
	command -v curl >/dev/null 2>&1 || die "curl is needed to install Pi Roam"
	installer=$(mktemp)
	curl -fsSL "$INSTALLER" -o "$installer" || die "couldn't download Pi Roam's installer"
	sh "$installer" --yes </dev/null >&2 || die "Pi Roam's installer failed"
	rm -f "$installer"
	hash -r
	command -v pi-roam >/dev/null 2>&1 || die "Pi Roam was installed, but pi-roam is not in ~/.local/bin or on PATH"
}

choose_pi() {
	if [ -n "$pi" ]; then return; fi
	running=$(pi-roam list </dev/null 2>/dev/null | awk '$1 ~ /^[a-z0-9][a-z0-9-]*$/ && $2 == "running" { print $1 }')
	case $(printf '%s' "$running" | grep -c .) in
		0) pi=default ;;
		1) pi=$running ;;
		*) die "several Pis run here; choose one with --pi: $(printf '%s' "$running" | tr '\n' ' ')" ;;
	esac
}

state_of() {
	pi-roam list </dev/null 2>/dev/null | awk -v pi="$pi" '$1 == pi { print $2 }'
}

start_pi() {
	if [ "$(state_of)" = running ]; then
		say "using the running Pi $pi"
		return
	fi
	say "starting the Pi $pi"
	pi-roam start --pi "$pi" ${port:+--port "$port"} </dev/null >/dev/null || die "the Pi $pi didn't start"
	started=1
	tries=0
	while [ "$(state_of)" != running ]; do
		tries=$((tries + 1))
		[ "$tries" -lt 60 ] || die "the Pi $pi didn't start in a minute"
		sleep 1
	done
}

install_plugin() {
	p_line=$(pi-roam plugin list --pi "$pi" </dev/null 2>/dev/null | awk -v p="$PLUGIN" '$2 == p { print; exit }')
	if [ -n "$p_line" ]; then
		p_ver=$(printf '%s\n' "$p_line" | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
		case "$p_ver" in
			'' | 0.[0-7].*)
				say "updating the always-on plugin${p_ver:+ ($p_ver)} from $SOURCE"
				pi-roam plugin update "$SOURCE" --pi "$pi" </dev/null >&2 || die "the plugin is too old and didn't update"
				return
				;;
		esac
		say "using the running always-on plugin${p_ver:+ ($p_ver)}"
		return
	fi
	case "$SOURCE" in git:*) command -v git >/dev/null 2>&1 || die "git is needed to install the plugin" ;; esac
	say "installing the plugin from $SOURCE"
	pi-roam plugin install "$SOURCE" --yes --pi "$pi" </dev/null >&2 || die "the plugin didn't install"
}

# Runs the plugin's command always-on-pair over the Pi's socket, as pi-roam runs its own, and follows the pairing by its
# id until it is done: the plugin's ssh.ts has the same.
pair() {
	data=$(pi-roam paths --pi "$pi" </dev/null | sed -n 's/^data  *//p')
	[ -n "$data" ] || die "the Pi's data folder isn't known"
	# Node comes with every Pi Roam: beside pi-roam, or in the build its installer's link names.
	node=$(command -v node || true)
	[ -n "$node" ] || node="$(dirname "$(dirname "$(readlink -f "$(command -v pi-roam)")")")/node/bin/node"
	if [ "$relay" = tailscale ]; then
		say "waiting for the plugin (embedded Tailscale node)"
		limit=300
	else
		say "waiting for the plugin (it may download tailcat first)"
		limit=180
	fi
	code=$(cd "$data" && "$node" -e '
const [relay, key, name, hostname, limit] = process.argv.slice(1);
const ask = (command, args) => new Promise((resolve, reject) => {
	const socket = require("node:net").connect("server.sock");
	let text = "";
	socket.setTimeout(30000, () => socket.destroy(new Error("the Pi did not answer")));
	socket.on("connect", () => socket.write(JSON.stringify({ kind: "command", name: command, args }) + "\n"));
	socket.on("data", (data) => { text += data; });
	socket.on("error", reject);
	socket.on("close", () => {
		let said = {};
		try { said = JSON.parse(text); } catch {}
		if (said.kind === "answer") resolve(said.value);
		else if (said.kind === "unknown") reject(new Error("the always-on plugin is too old: update it"));
		else reject(new Error(said.error || "the Pi did not answer"));
	});
});
(async () => {
	const start = { attempt: require("node:crypto").randomUUID(), relay, key, name: name || "Computer" };
	if (hostname) start.hostname = hostname;
	const until = Date.now() + Number(limit) * 1000;
	let said = await ask("always-on-pair", start);
	for (let shown; ; ) {
		const { attempt } = said;
		if (attempt?.id !== start.attempt) throw new Error("another pairing took its place, or the Pi restarted");
		if (attempt.authUrl && attempt.authUrl !== shown) {
			shown = attempt.authUrl;
			console.error("always-on: open this link to sign this Pi in to Tailscale:\nalways-on: " + shown);
		}
		if (attempt.outcome === "done") return console.log(attempt.code);
		if (attempt.outcome === "failed") throw new Error("the plugin refused: " + attempt.reason);
		if (Date.now() > until) throw new Error("the plugin did not answer in time");
		await new Promise((resolve) => setTimeout(resolve, 1000));
		said = await ask("always-on-status", { attempt: start.attempt });
	}
})().catch((error) => { console.error("always-on: " + error.message); process.exit(1); });
' "$relay" "$allow" "$label" "$ts_hostname" "$limit" </dev/null) || exit 1
}

start_at_boot() {
	if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
		say "note: no systemd user session here, so the Pi doesn't start by itself after a reboot"
		return
	fi
	units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
	unit="pi-roam-$pi.service"
	mkdir -p "$units"
	if [ ! -f "$units/$unit" ]; then
		cat >"$units/$unit" <<EOF
[Unit]
Description=Pi Roam ($pi)
After=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
Environment="PATH=$PATH"
ExecStart="$(command -v pi-roam)" start --pi $pi
ExecStop="$(command -v pi-roam)" stop --pi $pi
StandardOutput=null

[Install]
WantedBy=default.target
EOF
	fi
	if systemctl --user daemon-reload && systemctl --user enable "$unit" >/dev/null 2>&1 &&
		loginctl enable-linger >/dev/null 2>&1; then
		say "the Pi starts with this computer ($unit)"
	else
		say "note: couldn't set the Pi to start with this computer; run: sudo loginctl enable-linger $(id -un)"
	fi
}

main "$@"
