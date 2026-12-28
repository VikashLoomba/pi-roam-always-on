#!/bin/sh
# Sets this computer up as an always-on Pi: installs Pi Roam unless it is there, starts a Pi (or takes one that runs),
# installs the always-on plugin in it, lets one computer in by its key, and prints the pairing code for that computer.
#
#   curl -fsSL https://raw.githubusercontent.com/VikashLoomba/pi-roam-always-on/main/setup.sh | sh -s -- --allow <key>
#
# The plugin's settings show this command with the key filled in. Over SSH the plugin runs this same script.
# The pairing code is a secret: with the other computer's key, it makes its holder this Pi's owner.

set -eu

SOURCE=${ALWAYS_ON_SOURCE:-git:github.com/VikashLoomba/pi-roam-always-on}
INSTALLER=https://pi.dev/roam/install.sh
PLUGIN=vikash.always-on

usage() {
	cat <<'EOF'
Usage: setup.sh --allow <key> [--relay <tailcat|tailscale>] [--name <text>] [--pi <name>] [--port <n>] [--ts-hostname <name>] [--no-boot]
       setup.sh --list

  --allow        the key of the computer to let in, as its always-on plugin shows it (nodekey:...)
  --relay        which relay to use: tailcat (default) or tailscale
  --name         what to call that computer here
  --pi           the Pi to use; made when there is none of that name (default: the one that runs, else "default")
  --port         the port for a Pi this starts
  --ts-hostname  requested Tailscale node hostname when using --relay tailscale
  --no-boot      don't start a Pi this started when this computer starts; one that ran already is left as it is
  --list         print this computer's Pis and change nothing
EOF
}

say() { printf '%s\n' "always-on: $*" >&2; }
die() {
	say "$*"
	exit 1
}
need() { [ "$1" -ge 2 ] || die "$2 needs a value"; }

main() {
	allow='' relay=tailcat label='' pi='' port='' ts_hostname='' boot=1 list=0 started=0
	while [ $# -gt 0 ]; do
		case "$1" in
			--allow) need $# "$1"; allow=$2; shift 2 ;;
			--relay) need $# "$1"; relay=$2; shift 2 ;;
			--name) need $# "$1"; label=$2; shift 2 ;;
			--pi) need $# "$1"; pi=$2; shift 2 ;;
			--port) need $# "$1"; port=$2; shift 2 ;;
			--ts-hostname) need $# "$1"; ts_hostname=$2; shift 2 ;;
			--no-boot) boot=0; shift ;;
			--list) list=1; shift ;;
			-h | --help) usage; exit 0 ;;
			*) usage >&2; die "unknown option $1" ;;
		esac
	done

	PATH="$HOME/.local/bin:$PATH"
	export PATH
	find_roam

	if [ "$list" = 1 ]; then
		list_pis
		return
	fi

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
	# A Pi that ran already keeps the way it starts.
	if [ "$boot" = 1 ] && [ "$started" = 1 ]; then start_at_boot; fi

	say "done. Paste this pairing code into the always-on plugin on the other computer. Keep it secret."
	printf 'pairing-code %s\n' "$code"
}

# ssh runs this with a short PATH, without what nvm and the like add in a shell's startup files: pi-roam is looked for
# beside the node a Pi runs with now, then where this user's own shell finds it.
find_roam() {
	if command -v pi-roam >/dev/null 2>&1; then return; fi
	bin=$(ps -u "$(id -u)" -o args= 2>/dev/null | sed -n 's#^\(/[^ ]*\)/node /[^ ]*/pi-roam/dist/supervisor\.js .*#\1#p' | head -n 1)
	if [ -z "$bin" ] || [ ! -x "$bin/pi-roam" ]; then
		bin=$("${SHELL:-/bin/sh}" -lic 'command -v pi-roam' </dev/null 2>/dev/null | sed -n 's#^\(/.*\)/pi-roam$#\1#p' | tail -n 1)
	fi
	if [ -n "$bin" ] && [ -x "$bin/pi-roam" ]; then PATH="$bin:$PATH"; fi
}

# One line per Pi: pi <name> <running|...> <port or ->
# For a running Pi with vikash.always-on enabled, also prints:
#   pi-plugin <name> <version> <relay|-> <tsState|-> <tsHost|->
list_pis() {
	if ! command -v pi-roam >/dev/null 2>&1; then
		echo "roam missing"
		return
	fi
	echo "roam installed"
	pi-roam list </dev/null 2>/dev/null | awk '$1 ~ /^[a-z0-9][a-z0-9-]*$/ && NF >= 3 {
		print $1, $2, ($3 ~ /^[0-9]+$/ ? $3 : "-")
	}' | while read -r p_name p_state p_port; do
		printf 'pi %s %s %s\n' "$p_name" "$p_state" "$p_port"
		if [ "$p_state" = running ]; then
			inspect_pi_plugin "$p_name"
		fi
	done
}

# Extracts a simple JSON string field from a single-line JSON file without requiring jq or python.
json_str() {
	sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" "$2" 2>/dev/null | head -n 1
}

inspect_pi_plugin() {
	p_line=$(pi-roam plugin list --pi "$1" </dev/null 2>/dev/null | awk -v p="$PLUGIN" '$2 == p && $3 == "on" { print; exit }')
	if [ -z "$p_line" ]; then return; fi
	p_ver=$(printf '%s\n' "$p_line" | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1)
	[ -n "$p_ver" ] || p_ver='unknown'
	p_relay='-'
	p_ts_state='-'
	p_ts_host='-'
	p_data=$(pi-roam paths --pi "$1" </dev/null 2>/dev/null | sed -n 's/^data  *//p')
	if [ -n "$p_data" ]; then
		if [ -f "$p_data/always-on/status.json" ]; then
			v=$(json_str relay "$p_data/always-on/status.json"); [ -n "$v" ] && p_relay=$v
			v=$(json_str tailscaleState "$p_data/always-on/status.json"); [ -n "$v" ] && p_ts_state=$v
			v=$(json_str tailscaleHost "$p_data/always-on/status.json"); [ -n "$v" ] && p_ts_host=$v
		elif [ -f "$p_data/always-on/tsnet/tailscaled.state" ]; then
			p_ts_state='provisioned'
		fi
	fi
	printf 'pi-plugin %s %s %s %s %s\n' "$1" "$p_ver" "$p_relay" "$p_ts_state" "$p_ts_host"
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
	running=$(list_pis | awk '$1 == "pi" && $3 == "running" { print $2 }')
	case $(printf '%s' "$running" | grep -c .) in
		0) pi=default ;;
		1) pi=$running ;;
		*) die "several Pis run here; choose one with --pi: $(printf '%s' "$running" | tr '\n' ' ')" ;;
	esac
}

state_of() { list_pis | awk -v pi="$pi" '$1 == "pi" && $2 == pi { print $3 }'; }

start_pi() {
	if [ "$(state_of)" = running ]; then
		say "using the running Pi $pi"
		return
	fi
	say "starting the Pi $pi"
	# Its output holds an owner link: it stays out of this script's.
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
		needs_update=0
		if [ "$relay" = tailscale ]; then
			case "$p_ver" in
				'' | 0.1.* | 0.2.* | 0.3.*) needs_update=1 ;;
			esac
		fi
		if [ "$needs_update" = 1 ]; then
			say "updating the always-on plugin ($p_ver) from $SOURCE for Tailscale support"
			pi-roam plugin update "$SOURCE" --pi "$pi" </dev/null >&2 || say "note: plugin update skipped"
		else
			say "using the running always-on plugin${p_ver:+ ($p_ver)}"
		fi
		return
	fi
	case "$SOURCE" in git:*) command -v git >/dev/null 2>&1 || die "git is needed to install the plugin" ;; esac
	say "installing the plugin from $SOURCE"
	pi-roam plugin install "$SOURCE" --yes --pi "$pi" </dev/null >&2 || die "the plugin didn't install"
}

# The plugin watches its folder in the Pi's data for a request, which only this user can write, and answers beside it.
pair() {
	data=$(pi-roam paths --pi "$pi" </dev/null | sed -n 's/^data  *//p')
	[ -n "$data" ] || die "the Pi's data folder isn't known"
	dir="$data/always-on"
	id=$$-$(date +%s)
	umask 077
	mkdir -p "$dir"
	if [ -n "$ts_hostname" ]; then
		printf '{"id":"%s","relay":"%s","key":"%s","name":"%s","hostname":"%s"}\n' "$id" "$relay" "$allow" "$label" "$ts_hostname" >"$dir/pair-request.new"
	else
		printf '{"id":"%s","relay":"%s","key":"%s","name":"%s"}\n' "$id" "$relay" "$allow" "$label" >"$dir/pair-request.new"
	fi
	mv "$dir/pair-request.new" "$dir/pair-request.json"
	if [ "$relay" = tailscale ]; then
		say "waiting for the plugin (starting embedded Tailscale node)"
		limit=300
	else
		say "waiting for the plugin (it may download tailcat first)"
		limit=180
	fi
	tries=0
	shown_auth=''
	while [ ! -f "$dir/pair-answer-$id" ]; do
		if [ -f "$dir/pair-auth-$id" ]; then
			auth_url=$(cat "$dir/pair-auth-$id" 2>/dev/null || true)
			if [ -n "$auth_url" ] && [ "$auth_url" != "$shown_auth" ]; then
				shown_auth=$auth_url
				say "open this link to sign this Pi in to Tailscale:"
				printf 'tailscale-auth-url %s\n' "$auth_url" >&2
			fi
		fi
		tries=$((tries + 1))
		if [ "$tries" -ge "$limit" ]; then
			rm -f "$dir/pair-request.json" "$dir/pair-auth-$id"
			die "the plugin didn't answer in time; see $(pi-roam paths --pi "$pi" </dev/null | sed -n 's/^log  *//p')"
		fi
		sleep 1
	done
	answer=$(cat "$dir/pair-answer-$id")
	rm -f "$dir/pair-answer-$id" "$dir/pair-auth-$id"
	case "$answer" in
		"ok "*) code=${answer#ok } ;;
		*) die "the plugin refused: ${answer#error }" ;;
	esac
}

# Best effort: without a systemd of this user's, it says so.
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

# Called last, so a download cut short runs nothing.
main "$@"
