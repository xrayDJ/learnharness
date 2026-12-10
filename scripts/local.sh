#!/usr/bin/env bash
#
# local.sh — build and install this checkout as the LearnHarness desktop app,
# with local dictation (docs/local-stt-implementation-plan.md, phases E and E2).
#
#   scripts/local.sh setup   guided, interactive: dictation runtime and model,
#                            then build the app from this checkout and install it
#   scripts/local.sh run     open the installed app (same as the app menu)
#   scripts/local.sh stop    quit the installed app
#
# The installed app never updates itself (decision 23). To get a newer version,
# pull this checkout (or merge upstream into it) and rerun setup.
# macOS, and Linux: Debian-family gets a .deb, other distros an AppImage in
# ~/.local/bin. setup needs an interactive terminal.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECK="$REPO/scripts/local-stt-check.ts"
TRANSCRIBE_VERSION=0.5.2
STOP_WAIT_SECONDS=10

usage() {
	sed -n '3,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
	echo "local.sh: $*" >&2
	exit 1
}

say() {
	printf '%s\n' "$*"
}

step() {
	printf '\n== %s\n' "$*"
}

# ─── Platform ───────────────────────────────────────────────────────────────
# Every path below is a variable so tests can point it at a throwaway tree.

OS=""
ARCH=""
TUPLE=""
USERDATA=""
PACKAGE=""
APP_PROCESS=""
DEB_BINARY=/opt/LearnHarness/learnharness
APPIMAGE="$HOME/.local/bin/LearnHarness.AppImage"
DESKTOP_FILE="$HOME/.local/share/applications/learnharness.desktop"
ICON_FILE="$HOME/.local/share/icons/hicolor/512x512/apps/learnharness.png"
MAC_APP=/Applications/LearnHarness.app

detect_platform() {
	local machine
	machine="$(uname -m)"
	case "$(uname -s)" in
	Linux)
		OS=linux
		USERDATA="${XDG_CONFIG_HOME:-$HOME/.config}/LearnHarness"
		APP_PROCESS=learnharness
		case "$machine" in
		x86_64 | amd64) ARCH=x64 TUPLE=linux-x64-cpu-vulkan ;;
		aarch64 | arm64) ARCH=arm64 TUPLE=linux-arm64-cpu-vulkan ;;
		*) die "unsupported Linux architecture: $machine" ;;
		esac
		if command -v dpkg >/dev/null && command -v apt >/dev/null; then PACKAGE=deb; else PACKAGE=appimage; fi
		;;
	Darwin)
		OS=darwin
		USERDATA="$HOME/Library/Application Support/LearnHarness"
		APP_PROCESS=LearnHarness
		PACKAGE=app
		case "$machine" in
		arm64) ARCH=arm64 TUPLE=darwin-arm64-metal ;;
		x86_64) ARCH=x64 TUPLE=darwin-x64-cpu ;;
		*) die "unsupported macOS architecture: $machine" ;;
		esac
		;;
	*)
		die "only Linux and macOS are supported for now (this is $(uname -s))"
		;;
	esac
}

# The installed app's executable, or nothing.
installed_app() {
	case "$OS" in
	linux)
		if [[ -x $DEB_BINARY ]]; then printf '%s' "$DEB_BINARY"
		elif [[ -x $APPIMAGE ]]; then printf '%s' "$APPIMAGE"; fi
		;;
	darwin)
		if [[ -d $MAC_APP ]]; then printf '%s' "$MAC_APP"; fi
		;;
	esac
	return 0
}

# PID of the app's main process: the oldest one with the app's name. Its
# helpers and the dictation child carry the same name but started later.
app_pid() {
	pgrep -o -x "$APP_PROCESS" 2>/dev/null || true
}

# ─── Prompts and helpers ────────────────────────────────────────────────────

confirm() {
	local prompt=$1 default=${2:-y} hint reply
	if [[ $default == y ]]; then hint="Y/n"; else hint="y/N"; fi
	read -r -p "$prompt [$hint] " reply || die "no answer (setup needs an interactive terminal)"
	reply=${reply:-$default}
	[[ $reply == [Yy]* ]]
}

# ask PROMPT [DEFAULT] → the answer on stdout, with a leading ~ expanded.
ask() {
	local reply
	read -r -p "$1${2:+ [$2]}: " reply || die "no answer (setup needs an interactive terminal)"
	reply=${reply:-${2:-}}
	if [[ $reply == "~" || $reply == "~/"* ]]; then reply="$HOME${reply:1}"; fi
	printf '%s' "$reply"
}

# JSON field from the helper's output: json_get JSON EXPRESSION (JS over `j`).
json_get() {
	node -e 'const j = JSON.parse(process.argv[1]); const v = (0, eval)("(j) => " + process.argv[2])(j); if (v !== undefined && v !== null) console.log(Array.isArray(v) ? v.join("\n") : v);' "$1" "$2"
}

check() {
	node "$CHECK" "$@" || true
}

# ─── setup ──────────────────────────────────────────────────────────────────

RUNTIME_OK=false
DATA_DIR=""

setup_preflight() {
	step "1/6 Preflight"
	command -v node >/dev/null || die "node is not installed; install Node.js 24 or newer"
	local major
	major="$(node -p 'process.versions.node.split(".")[0]')"
	((major >= 24)) || die "node $(node -v) is too old; setup needs Node.js 24+ (type stripping)"
	command -v npm >/dev/null || die "npm is not installed"
	say "node $(node -v), npm $(npm -v)"
	[[ -z "$(app_pid)" ]] || die "LearnHarness is running; quit it first (setup replaces the installed app)"
	case "$PACKAGE" in
	deb) say "Linux with dpkg/apt: the app is built as a .deb and installed with sudo, replacing any installed LearnHarness." ;;
	appimage) say "Linux without dpkg/apt: the app is built as an AppImage and installed in $APPIMAGE (no sudo)." ;;
	app) say "macOS: the app is built unsigned and installed as $MAC_APP, replacing any installed copy." ;;
	esac
	DATA_DIR="$USERDATA/data"
	say "The app keeps your data in $USERDATA."
	say "setup only writes to its runtimes/ and models/ folders there."
}

setup_tuple() {
	step "2/6 Host"
	say "Detected $OS/$ARCH → @transcribe-cpp/$TUPLE@$TRANSCRIBE_VERSION"
	case "$TUPLE" in
	*-vulkan) say "That provider carries the CPU and Vulkan backends (about 21 MB download, 64 MB on disk)." ;;
	*-metal) say "That provider carries the CPU and Metal backends." ;;
	*-cpu) say "That provider carries the CPU backend only (no GPU build exists for this host)." ;;
	esac
}

setup_runtime() {
	step "3/6 Dictation runtime"
	local result prefix installed choice
	result="$(check runtime "$DATA_DIR")"
	prefix="$(json_get "$result" j.prefix)"
	installed="$(json_get "$result" j.ok)"
	if [[ $installed == true ]]; then
		say "transcribe-cpp $TRANSCRIBE_VERSION is already installed at $prefix."
		say "  k) keep it"
		say "  1) reinstall the npm provider (@transcribe-cpp/$TUPLE)"
		say "  s) skip: dictation stays off with a named reason"
		choice="$(ask "Choice" k)"
	else
		say "  1) install the npm provider (@transcribe-cpp/$TUPLE) into $prefix"
		say "  s) skip: dictation stays off with a named reason"
		choice="$(ask "Choice" 1)"
	fi
	case "$choice" in
	k | K)
		[[ $installed == true ]] || die "nothing installed to keep"
		;;
	1)
		mkdir -p "$prefix"
		say "Installing transcribe-cpp@$TRANSCRIBE_VERSION …"
		npm install --ignore-scripts --no-audit --no-fund --prefix "$prefix" "transcribe-cpp@$TRANSCRIBE_VERSION" ||
			die "npm install failed; see the output above"
		;;
	s | S)
		RUNTIME_OK=false
		say "Skipped. Dictation will report that no runtime is installed."
		return
		;;
	*)
		die "unknown choice: $choice"
		;;
	esac
	result="$(check runtime "$DATA_DIR")"
	if [[ "$(json_get "$result" j.ok)" == true ]]; then
		RUNTIME_OK=true
		say "Runtime ready (backend $(json_get "$result" j.backend))."
	else
		RUNTIME_OK=false
		say "The runtime is not usable: $(json_get "$result" 'j.rejections.map((r) => r.reason)')"
	fi
}

# Absolute path with symlinks resolved, portable to BSD `pwd` (macOS readlink
# has no -f). Both ends exist wherever this is used.
absolute_path() {
	printf '%s/%s\n' "$(cd "$(dirname "$1")" && pwd -P)" "$(basename "$1")"
}

# Link a validated model into models/ so the installed app's scan finds it.
link_model() {
	local file=$1 dir=$2 link
	link="$dir/$(basename "$file")"
	mkdir -p "$dir"
	if [[ -L $link ]]; then
		if [[ "$(readlink "$link")" == "$file" ]]; then
			say "Already linked: $link"
			return
		fi
		say "Replacing the existing link $link → $(readlink "$link")"
		rm "$link"
	elif [[ -e $link ]]; then
		# The app owns this folder: a model already sitting there needs no link,
		# and a self-referential one would be worse than none.
		if [[ "$(absolute_path "$file")" == "$(absolute_path "$link")" ]]; then
			say "Already in the models folder: $link"
			return
		fi
		die "$link already exists and is not a link; rename one of them"
	fi
	ln -s "$file" "$link"
	say "Linked $link → $file"
}

setup_model() {
	step "4/6 Dictation model"
	if [[ $RUNTIME_OK != true ]]; then
		say "No usable runtime, so no model can be checked; none is linked."
		say "Rerun scripts/local.sh setup after installing the runtime."
		return
	fi
	local result dir count i file choice found=()
	result="$(check models "$DATA_DIR")"
	dir="$(json_get "$result" j.dir)"
	while IFS= read -r file; do
		[[ -n $file ]] && found+=("$file")
	done < <(json_get "$result" 'j.models.map((m) => m.path)')
	count=${#found[@]}
	say "The app looks for models in $dir (never downloaded)."
	if ((count > 0)); then
		say "Models already there:"
		for ((i = 0; i < count; i++)); do say "  - ${found[$i]}"; done
		say "  k) keep them"
	else
		say "No ASR model there yet."
	fi
	say "  t) link a GGUF from elsewhere (type its path)"
	say "  n) no model for now"
	if ((count > 0)); then choice="$(ask "Choice" k)"; else choice="$(ask "Choice" t)"; fi

	case "$choice" in
	k | K) ((count > 0)) || die "no model to keep" ;;
	n | N)
		say "No model linked. Dictation will report that no model was found."
		return
		;;
	t | T)
		while :; do
			file="$(ask "Path to an ASR GGUF, streaming or not (empty to skip)")"
			if [[ -z $file ]]; then
				say "No model linked."
				return
			fi
			[[ $file == /* ]] || file="$PWD/$file"
			result="$(check model "$DATA_DIR" "$file")"
			if [[ "$(json_get "$result" j.ok)" == true ]]; then
				say "Valid: $(json_get "$result" j.variant)"
				link_model "$(json_get "$result" j.path)" "$dir"
				break
			fi
			say "Refused: $(json_get "$result" j.reason)"
		done
		;;
	*) die "unknown choice: $choice" ;;
	esac

	# With several streaming models the app takes the first by name: say which.
	result="$(check models "$DATA_DIR")"
	if (("$(json_get "$result" 'j.models.length')" > 1)); then
		say "Several models are in $dir; the app uses the first by name:"
		say "  $(json_get "$result" 'j.models[0].path')"
	fi
}

ARTIFACT=""

setup_build() {
	step "5/6 Build"
	say "This runs npm ci (reinstalls node_modules), npm run plugins:setup,"
	say "npm run build, node scripts/build-server.mjs and electron-builder."
	say "It takes a few minutes."
	confirm "Build the app now?" y || die "stopped before building; nothing was installed"
	local version builder=()
	version="$(node -p 'require(process.argv[1]).version' "$REPO/package.json")"
	case "$PACKAGE" in
	deb)
		builder=(--linux deb "--$ARCH")
		if [[ $ARCH == x64 ]]; then ARTIFACT="$REPO/dist/LearnHarness-$version-amd64.deb"; else ARTIFACT="$REPO/dist/LearnHarness-$version-arm64.deb"; fi
		;;
	appimage)
		builder=(--linux AppImage "--$ARCH")
		if [[ $ARCH == x64 ]]; then ARTIFACT="$REPO/dist/LearnHarness-$version-x86_64.AppImage"; else ARTIFACT="$REPO/dist/LearnHarness-$version-arm64.AppImage"; fi
		;;
	app)
		# The fork cannot sign or notarize with upstream's Apple account.
		builder=(--mac dir "--$ARCH" -c.mac.identity=null -c.mac.notarize=false)
		if [[ $ARCH == arm64 ]]; then ARTIFACT="$REPO/dist/mac-arm64/LearnHarness.app"; else ARTIFACT="$REPO/dist/mac/LearnHarness.app"; fi
		;;
	esac
	# One chain: inside `( … ) || die` bash ignores set -e, so a failed step
	# would otherwise go on to package and install a broken app.
	(
		cd "$REPO" &&
		say "→ npm ci" && npm ci &&
		say "→ npm run plugins:setup" && npm run plugins:setup &&
		say "→ npm run build" && rm -rf dist .next/standalone && npm run build &&
		say "→ node scripts/build-server.mjs" && node scripts/build-server.mjs &&
		say "→ electron-builder ${builder[*]}" && npx electron-builder "${builder[@]}" --publish never
	) || die "the build failed; see the output above"
	[[ -e $ARTIFACT ]] || die "the build finished but $ARTIFACT is missing"
	if [[ $PACKAGE == app ]]; then
		say "→ ad-hoc signature (Apple Silicon refuses unsigned apps)"
		codesign --force --deep -s - "$ARTIFACT" || die "codesign failed"
	fi
	say "Built $ARTIFACT"
}

setup_install() {
	step "6/6 Install"
	case "$PACKAGE" in
	deb)
		say "Installing $(basename "$ARTIFACT") with apt (asks for your password)."
		confirm "Install it now?" y || die "not installed; the package is at $ARTIFACT"
		sudo apt install --reinstall -y "$ARTIFACT" || die "apt could not install $ARTIFACT"
		;;
	appimage)
		confirm "Install it as $APPIMAGE?" y || die "not installed; the AppImage is at $ARTIFACT"
		mkdir -p "$(dirname "$APPIMAGE")" "$(dirname "$DESKTOP_FILE")" "$(dirname "$ICON_FILE")"
		cp "$ARTIFACT" "$APPIMAGE.tmp.$$" && chmod +x "$APPIMAGE.tmp.$$" && mv "$APPIMAGE.tmp.$$" "$APPIMAGE"
		cp "$REPO/build/icon.png" "$ICON_FILE"
		cat >"$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=LearnHarness
Exec="$APPIMAGE" %U
Icon=learnharness
Categories=Education;
StartupWMClass=learnharness
Terminal=false
EOF
		say "Installed $APPIMAGE and its menu entry. AppImages need FUSE (libfuse2) to start."
		;;
	app)
		confirm "Replace $MAC_APP with the new build?" y || die "not installed; the app is at $ARTIFACT"
		rm -rf "$MAC_APP"
		ditto "$ARTIFACT" "$MAC_APP" || die "could not copy the app to $MAC_APP"
		;;
	esac
	say "Installed. It never updates itself: pull and rerun scripts/local.sh setup for a newer version."
}

cmd_setup() {
	[[ -t 0 ]] || die "setup is interactive; run it from a terminal"
	detect_platform
	say "LearnHarness local setup — $REPO"
	setup_preflight
	setup_tuple
	setup_runtime
	setup_model
	setup_build
	setup_install
	say ""
	say "Done. Open LearnHarness from your app menu, or run: scripts/local.sh run"
}

# ─── run / stop ─────────────────────────────────────────────────────────────

cmd_run() {
	detect_platform
	local app
	app="$(installed_app)"
	[[ -n $app ]] || die "LearnHarness is not installed: run scripts/local.sh setup first"
	if [[ $OS == darwin ]]; then
		open -a "$app"
	elif command -v setsid >/dev/null; then
		setsid "$app" >/dev/null 2>&1 </dev/null &
	else
		nohup "$app" >/dev/null 2>&1 </dev/null &
	fi
	say "Opened $app"
}

cmd_stop() {
	detect_platform
	local pid waited=0
	pid="$(app_pid)"
	if [[ -z $pid ]]; then
		say "LearnHarness is not running"
		return 0
	fi
	if [[ $OS == darwin ]]; then
		osascript -e 'quit app "LearnHarness"' >/dev/null || die "could not ask LearnHarness to quit"
	else
		kill -TERM "$pid" 2>/dev/null || true
	fi
	while kill -0 "$pid" 2>/dev/null && ((waited < STOP_WAIT_SECONDS * 10)); do
		sleep 0.1
		waited=$((waited + 1))
	done
	if kill -0 "$pid" 2>/dev/null; then
		die "LearnHarness (PID $pid) is still running after ${STOP_WAIT_SECONDS}s"
	fi
	say "LearnHarness quit"
}

main() {
	case "${1:-}" in
	setup) cmd_setup ;;
	run) cmd_run ;;
	stop) cmd_stop ;;
	-h | --help | help) usage ;;
	*)
		usage >&2
		exit 64
		;;
	esac
}

# Sourcing the script (tests) defines the functions without running anything.
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
	main "$@"
fi
