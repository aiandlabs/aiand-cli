#!/usr/bin/env bash
# aiand one-line installer.
#
#   curl -fsSL https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.sh | bash
#   curl -fsSL https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.sh | bash -s -- --channel next
#   bash ~/.aiand/cli/install.sh update [--channel stable|next]
#   bash install.sh [update] --from aiand-offline-<version>-<platform>.tar.gz
#   bash install.sh [update] --mirror https://mirror.example.com/aiand-cli/releases
#   bash install.sh uninstall [--force] [--purge]
#
# Installs the latest ai& CLI release into ~/.aiand/cli and drops an `aiand`
# launcher on PATH via ~/.local/bin. With suitable Node, the release is the npm
# tarball for the version the latest GitHub release names; it must match both
# npm's sha512 (`dist.integrity`) and the sha256 in that release's SHA256SUMS.
# When Node is absent or too old, a release install instead verifies a host
# prebuilt executable and both installer scripts against that SHA256SUMS, then
# executes the native file directly (docs/adr/0001-installers-verify-npm-release.md).
# There is no fallback to the main branch or between verification routes after
# a failure: the installer stops. Those checks cover release artifacts, not this
# script: a fresh install runs it as fetched from GitHub, before anything is
# verified (the one-liner takes it from the latest release's assets, not main),
# so the bootstrap is trusted on first use. `update` runs the copy preserved by
# an already verified install.
# Re-running the installer replaces the previous install only after the new
# one is staged and verified — a failed stage leaves the old install
# untouched. The installer never rewrites or deletes anything under
# ~/.config/aiand (profiles, credentials, agent snapshots) — updating the CLI
# never unwires your agents. Answering yes to the closing login question runs
# `aiand login`, which stores a session there.
#
# `update` installs the latest release (or AIAND_VERSION) over an existing
# install. It always takes the release path, even when this script sits in a
# checkout or AIAND_SOURCE is set. Run from an install's own copy, it updates
# that install unless AIAND_DIR names another.
#
# `--channel next` installs the latest build of main instead: npm's `next`
# dist-tag, checked the same two ways, against npm's sha512 and the SHA256SUMS
# on the `next` prerelease on GitHub. It needs Node; there are no prebuilt
# executables for it. An install of a next build stays on next when it is
# installed over or updated; `--channel stable` (or `--channel latest`) goes
# back to releases (from the first release newer than the installed build, or
# AIAND_VERSION).
#
# `uninstall` turns every aiand-routed agent `off` first (via the installed
# CLI's `aiand init --off`, aborting before deleting anything when off fails
# so snapshots stay retryable), then removes the launcher and the
# checkout. Profiles, credentials, and snapshots under ~/.config/aiand are
# intentionally kept, unless `--purge` asks for a wipe (for a shared or loaner
# machine): then the installed CLI first runs `aiand logout --all` (or, on a
# CLI without it, `aiand logout` for every profile), which revokes the keys it
# minted and strips every agent's wiring, and the config directory is deleted
# after the files. The purge stops, deleting nothing, unless every key the CLI
# minted reports revoked (`--force` skips sign-out and says so). Like the checkout, that directory must canonicalize to a
# path strictly inside HOME, and its name must be `aiand`. An existing
# ~/.local/bin/aiand this installer did not write is never overwritten,
# executed, or removed.
#
# A network that reaches neither GitHub nor registry.npmjs.org has two ways in
# (docs/it-admin-install.md):
#   - Company mirrors. The npm tarball comes from the registry in your npm
#     config (npm config get registry, NPM_CONFIG_REGISTRY, .npmrc), fetched by
#     npm itself so its credentials, proxy and CA settings apply. The
#     SHA256SUMS and prebuilt files come from a mirror of the GitHub releases
#     (--mirror). Both checks still apply, and nothing falls back to the
#     public registry or GitHub when a mirror fails. `update` needs --mirror
#     again, unless IT set the downloadMirror managed policy (/etc/aiand/
#     policy.json, the macOS managed preferences, or the Windows policy
#     registry key), which needs no flag.
#   - An offline bundle (--from): the release's SHA256SUMS, npm
#     tarball, installer scripts and, when the release has one, the prebuilt
#     for one platform, as an archive or an unpacked directory. It installs
#     with no network, checked against the bundle's SHA256SUMS.
# A mirror or bundle supplies its own SHA256SUMS, so only --sums-sha256 ties
# what it installs to the real release.
# SHA256SUMS comes only from GitHub, --mirror, --from or the downloadMirror
# managed policy: no environment variable (set by a directory's .envrc, say)
# redirects it. The npm registry follows npm's own config, NPM_CONFIG_REGISTRY
# included, as npm install does; it cannot change what installs, because the
# tarball must still match the sha256 in that SHA256SUMS.
# Everything installs per user (~/.aiand/cli, ~/.local/bin, the shell rc
# files); nothing needs admin rights.
#
# Flags:
#   --channel stable|next  choose releases (default) or builds of main
#   --from <path>          install from an offline bundle
#   --mirror <url>         an https mirror of
#                          https://github.com/aiandlabs/aiand-cli/releases
#   --sums-sha256 <hex>    the SHA256SUMS read must have this sha256 (also
#                          AIAND_SUMS_SHA256, which can only refuse an install)
# Other knobs (environment only):
#   AIAND_VERSION=x.y.z                  install that release instead of the latest;
#                                        the only way to go to an older version
#                                        than the installed one (and nothing
#                                        below 0.8.0, the first release with a
#                                        SHA256SUMS, can be installed at all)
#   AIAND_SOURCE=https://…|/local/path   development only: build an unverified
#                                        clone of this source instead of a
#                                        release (https URLs must be
#                                        github.com/aiandlabs/aiand-cli)
#   AIAND_DIR=~/.aiand/cli               where the source lives
#   AIAND_SKIP_BUILD=1                   reuse the existing dist/ build
#   AIAND_INSTALL_VERBOSE=1              show full npm output
#   AIAND_UNINSTALL_FORCE=1              on uninstall, skip turning agents off
#   AIAND_NO_MODIFY_PATH=1               never touch shell rc PATH entries
#   NO_COLOR                             disable ANSI colors in this script
set -euo pipefail

SOURCE="${AIAND_SOURCE:-}"
DEFAULT_RELEASES_URL='https://github.com/aiandlabs/aiand-cli/releases'
# AIAND_INSTALL_RELEASES_URL and AIAND_INSTALL_NPM_REGISTRY are the installer
# tests' loopback double; main() puts --mirror, or the managed policy's mirror, first.
RELEASES_URL="${AIAND_INSTALL_RELEASES_URL:-${DEFAULT_RELEASES_URL}}"
# `npm-config`: the helper asks npm which registry to use.
NPM_REGISTRY="${AIAND_INSTALL_NPM_REGISTRY:-npm-config}"
FROM_PATH=""
# The unpacked offline bundle: the directory holding its SHA256SUMS.
FROM_DIR=""
SUMS_PIN="${AIAND_SUMS_SHA256:-}"
INSTALL_DIR="${AIAND_DIR:-${HOME}/.aiand/cli}"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=0
MIN_NODE_VERSION="${MIN_NODE_MAJOR}"
INSTALL_NOTES=()
STAGING_DIR=""
DOWNLOAD_DIR=""
LAUNCHER_TEMP=""
# The previous install, from the moment activate_staged_install moves it aside
# until the new one is in place. Set before the first move, so an interruption
# at any point after it can put the previous install back.
SWAP_PREVIOUS=""
INSTALL_STAGE_TOTAL=5

# When install.sh is piped (curl | bash), BASH_SOURCE[0] is unset; fall
# through to the clone path below. Otherwise, prefer the checkout this
# script already lives in so `./install.sh` installs local work in progress.
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

cleanup() {
  # Before anything is deleted: an update stopped between the two moves of the
  # swap (Ctrl-C, a closed terminal, SIGTERM) leaves INSTALL_DIR empty, and
  # `aiand` with it. Put the previous install back.
  if [[ -n "${SWAP_PREVIOUS}" && -d "${SWAP_PREVIOUS}" && ! -e "${INSTALL_DIR}" && ! -L "${INSTALL_DIR}" ]]; then
    if mv -- "${SWAP_PREVIOUS}" "${INSTALL_DIR}" 2>/dev/null; then
      SWAP_PREVIOUS=""
    else
      echo "error: the update was interrupted and the previous install could not be put back; it is at ${SWAP_PREVIOUS}" >&2
    fi
  fi
  if [[ -n "${STAGING_DIR}" && -d "${STAGING_DIR}" ]]; then
    rm -rf -- "${STAGING_DIR}"
  fi
  if [[ -n "${DOWNLOAD_DIR}" && -d "${DOWNLOAD_DIR}" ]]; then
    rm -rf -- "${DOWNLOAD_DIR}"
  fi
  if [[ -n "${LAUNCHER_TEMP}" ]]; then
    rm -f -- "${LAUNCHER_TEMP}"
  fi
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

supports_color() {
  # Progress goes to stderr; probe that fd so `curl | bash` still colors a TTY.
  [[ -t 2 && "${TERM:-}" != 'dumb' && -z "${NO_COLOR:-}" ]]
}

# Diagnostic stream: stderr is the only output channel the installer prints
# progress on, mirroring the CLI's answers-stdout rule.
# Flag values (a mirror URL, a bundle path) are cleaned like server text,
# with prebuilt_terminal_text below.
log() {
  local message
  message="$(prebuilt_terminal_text "$*")"
  if supports_color; then
    printf '\033[1;36m==>\033[0m %s\n' "${message}" >&2
  else
    printf '==> %s\n' "${message}" >&2
  fi
}

stage() {
  local number="$1"
  shift
  log "[$number/$INSTALL_STAGE_TOTAL] $*"
}

show_intro() {
  if supports_color; then
    printf '\033[1;36m' >&2
  fi
  printf '%s\n' \
    '  █████████    █████   ██████' \
    '  ███░░░░░███ ░░███   ███░░███' \
    ' ░███    ░███  ░███  ░░██████' \
    ' ░███████████  ░███   ██████' \
    ' ░███░░░░░███  ░███ ░███░░███' \
    ' ░███    ░███  ░███ ░███ ░░███' \
    ' █████   █████ █████░░█████░███' \
    '░░░░░   ░░░░░ ░░░░░  ░░░░░ ░░░' >&2
  if supports_color; then
    printf '\033[0m' >&2
  fi
  printf '\n' >&2
}

# Only https://github.com/aiandlabs/aiand-cli(.git) may be a URL source.
# Local paths (CI workspace, a fork checkout) stay allowed: they carry no
# network trust decision.
is_allowlisted_source() {
  local url="${1:-}" rest host path
  # A leading dash would reach `git clone` as an option (e.g. --upload-pack).
  [[ "${url}" == -* ]] && return 1
  if [[ "${url}" != *"://"* ]]; then
    # Local paths only. git@host:path and host:path are remotes, not files.
    [[ "${url}" == *"@"* ]] && return 1
    if [[ "${url}" =~ ^[A-Za-z]:([\\/].*)?$ ]]; then
      return 0
    fi
    [[ "${url}" == *":"* ]] && return 1
    return 0
  fi
  [[ "${url}" == https://* ]] || return 1
  rest="${url#https://}"
  # Reject userinfo, query, or fragment.
  [[ "${rest}" == *"@"* ]] && return 1
  [[ "${rest}" == *"?"* ]] && return 1
  [[ "${rest}" == *"#"* ]] && return 1
  host="${rest%%/*}"
  [[ "${host}" == "github.com" ]] || return 1
  if [[ "${rest}" == *"/"* ]]; then
    path="/${rest#*/}"
  else
    path="/"
  fi
  [[ "${path}" == "/aiandlabs/aiand-cli.git" || "${path}" == "/aiandlabs/aiand-cli" ]]
}

install_note() {
  INSTALL_NOTES+=("$1")
}

print_install_notes() {
  local note
  # Empty "${array[@]}" is an unbound variable under `set -u` on Bash 3.2 (macOS).
  ((${#INSTALL_NOTES[@]})) || return 0
  for note in "${INSTALL_NOTES[@]}"; do
    echo "Note: ${note}"
  done
}

# Post-install summary on stdout: which PATH coding agents are present, and
# the install hint for each one that is missing. The hint is that adapter's
# install.command, printed by the package just installed, so the shell script
# does not carry a second copy. A missing script (an older release) does not
# fail the install. Wiring still waits for `aiand init`.
print_agent_summary() {
  local summary="${1}/dist/agents/install-summary.js"
  [[ -f "${summary}" ]] || return 0
  command -v node >/dev/null 2>&1 || return 0
  node --disable-warning=ExperimentalWarning "${summary}" || true
}

node_meets_minimum() {
  local version major minor
  version="$(node -p "process.versions.node" 2>/dev/null || echo "0.0.0")"
  major="${version%%.*}"
  minor="${version#*.}"
  minor="${minor%%.*}"
  [[ "${major}" =~ ^[0-9]+$ && "${minor}" =~ ^[0-9]+$ ]] || return 1
  ((major > MIN_NODE_MAJOR || (major == MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR)))
}

# True iff package.json's top-level `name` is @aiand/cli. A grep for the
# string would also match nested keys (e.g. metadata.name), which is not
# enough identity for rm -rf.
is_aiand_cli_package() {
  local pkg="${1:-}"
  [[ -f "${pkg}" ]] || return 1
  # Uninstall must still identify a valid checkout when `node` is missing
  # from PATH (the launcher bakes an absolute Node path at install time).
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      } catch {
        process.exit(1);
      }
      process.exit(parsed && parsed.name === "@aiand/cli" ? 0 : 1);
    ' -- "${pkg}" 2>/dev/null && return 0
    return 1
  fi
  # No node on PATH: the first "name" key only, so a nested
  # metadata.name cannot authorize rm -rf.
  local line first=""
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" =~ \"name\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]]; then
      first="${BASH_REMATCH[1]}"
      break
    fi
  done < "${pkg}"
  [[ "${first}" == "@aiand/cli" ]]
}

# True iff the installer recorded this checkout as its own (or it is the
# default-path checkout from before markers existed). Ownership metadata, not
# the package name, authorizes rm -rf: any @aiand/cli-named source checkout
# cloned by hand under $HOME/src would otherwise be deletable via AIAND_DIR.
OWNERSHIP_MARKER=".aiand-installer-owned"
# Baked into every launcher this installer (and install.ps1) writes; its
# presence is how uninstall and re-install tell ours from a foreign file.
LAUNCHER_HEADER="aiand launcher"
is_installer_owned() {
  local dir="${1:-}" home_real
  home_real="$(cd "${HOME}" 2>/dev/null && pwd -P || printf '%s' "${HOME}")"
  [[ -f "${dir}/${OWNERSHIP_MARKER}" ]] && return 0
  [[ "${dir}" == "${home_real}/.aiand/cli" ]] && is_aiand_cli_package "${dir}/package.json"
}

# True iff the file at $1 was written by the aiand installer (install.sh's
# launcher and install.ps1's shim pair both bake an "aiand launcher"
# header). A foreign ~/.local/bin/aiand must never be overwritten,
# executed, or deleted. Pure bash so uninstall --force keeps working with
# node and grep off PATH (same reason is_aiand_cli_package has a fallback).
is_aiand_launcher() {
  local launcher="${1:-}" line
  [[ -f "${launcher}" ]] || return 1
  while IFS= read -r line || [[ -n "${line}" ]]; do
    [[ "${line}" == *"${LAUNCHER_HEADER}"* ]] && return 0
  done <"${launcher}"
  return 1
}

# Refuse to install over a foreign launcher. Called up front in main so a
# refusal happens before any clone/build/swap (a failed install leaves the
# old install untouched, like every other early failure), and again in
# install_cli_launcher as defense-in-depth.
refuse_foreign_launcher() {
  local launcher_path="${1:-}"
  if [[ -e "${launcher_path}" ]] && ! is_aiand_launcher "${launcher_path}"; then
    echo "Error: ${launcher_path} was not written by the aiand installer; it was left untouched. Move or remove it and re-run the installer." >&2
    exit 1
  fi
}

# Best-effort: a read-only checkout must never fail an install over the
# marker — uninstall falls back to refusing, which errs toward keeping files.
mark_installer_owned() {
  local dir="${1:-}"
  printf 'aiand-cli installer ownership marker\n' >"${dir}/${OWNERSHIP_MARKER}" 2>/dev/null || true
  # Keep the marker out of `git status` so the next update's local-changes
  # check does not trip over our own file.
  if [[ -d "${dir}/.git/info" ]]; then
    printf '%s\n' "/${OWNERSHIP_MARKER}" >>"${dir}/.git/info/exclude" 2>/dev/null || true
  fi
}

print_tool_instructions() {
  echo "Install ${1} and rerun this installer." >&2
  echo >&2
  echo "Options:" >&2
  echo "  - https://nodejs.org/en/download (Node.js ${MIN_NODE_VERSION}+, ships with npm)" >&2
  echo "  - nvm: https://github.com/nvm-sh/nvm#installing-and-updating" >&2
  if command -v apt-get >/dev/null 2>&1; then
    echo "  - NodeSource on Debian/Ubuntu (review the setup script before running it):" >&2
    echo "      curl -fsSL https://deb.nodesource.com/setup_${MIN_NODE_MAJOR}.x -o /tmp/nodesource-setup.sh" >&2
    echo "      less /tmp/nodesource-setup.sh" >&2
    echo "      sudo bash /tmp/nodesource-setup.sh && sudo apt-get install -y nodejs git" >&2
  fi
}

discover_windows_node() {
  # Windows (Git Bash / MSYS / Cygwin): Node is frequently installed but not on
  # the PATH the shell inherits (e.g. C:\Program Files\nodejs). Probe the common
  # install location and add it to PATH for this session before giving up.
  case "$(uname -s)" in
    MINGW* | MSYS* | CYGWIN*)
      if ! command -v node >/dev/null 2>&1; then
        local win_node candidates=() win_pf
        if command -v cygpath >/dev/null 2>&1 && [[ -n "${PROGRAMFILES:-}" ]] \
          && win_pf="$(cygpath -u "${PROGRAMFILES}" 2>/dev/null)"; then
          candidates+=("${win_pf}/nodejs")
        fi
        if [[ -n "${PROGRAMFILES:-}" || -n "${ProgramFiles:-}" ]]; then
          candidates+=("/c/Program Files/nodejs")
        fi
        for win_node in "${candidates[@]}"; do
          if [[ -x "${win_node}/node.exe" || -x "${win_node}/node" ]]; then
            PATH="${win_node}:${PATH}"
            export PATH
            break
          fi
        done
      fi
      ;;
  esac
}

ensure_toolchain() {
  discover_windows_node
  if command -v node >/dev/null 2>&1 && node_meets_minimum; then
    :
  else
    if command -v node >/dev/null 2>&1; then
      local current
      current="$(node -p "process.versions.node" 2>/dev/null || echo "unknown")"
      echo "Node.js ${MIN_NODE_VERSION}+ is required (found ${current})." >&2
    else
      echo "Node.js ${MIN_NODE_VERSION}+ is required to run the CLI." >&2
    fi
    if [[ "$(uname -s)" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
      # Prompt from the controlling terminal so this works under `curl … | bash`,
      # where stdin is the script stream (a plain `read -p` prompt never shows and
      # would consume the next line of the script).
      local install_node
      if [[ -r /dev/tty ]]; then
        read -r -p "Install Node.js with Homebrew now? [y/N] " install_node </dev/tty
      else
        read -r -p "Install Node.js with Homebrew now? [y/N] " install_node
      fi
      if [[ ! "${install_node}" =~ ^[Yy]$ ]]; then
        print_tool_instructions "Node.js ${MIN_NODE_VERSION}+"
        exit 1
      fi
      echo "Installing Node.js with Homebrew..."
      brew install node
      if ! node_meets_minimum; then
        echo "Node.js ${MIN_NODE_VERSION}+ is still required after install." >&2
        print_tool_instructions "Node.js ${MIN_NODE_VERSION}+"
        exit 1
      fi
    else
      print_tool_instructions "Node.js ${MIN_NODE_VERSION}+"
      exit 1
    fi
  fi
}

# git and npm are only needed to build from source (AIAND_SOURCE or a local
# checkout); a release install needs Node alone.
require_tools() {
  local tool
  for tool in "$@"; do
    if ! command -v "${tool}" >/dev/null 2>&1; then
      echo "Missing required command: ${tool}" >&2
      if [[ "${tool}" == "npm" ]]; then
        # npm ships with Node.js, so the Node install options apply.
        print_tool_instructions "${tool}"
      else
        echo "Install git (https://git-scm.com/downloads) and rerun this installer." >&2
      fi
      exit 1
    fi
  done
}

# Refuse to replace INSTALL_DIR unless it is ours and holds nothing a swap
# would lose. $1 is clone (an AIAND_SOURCE build) or release.
check_install_dir_replaceable() {
  local mode="$1"
  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    if ! command -v git >/dev/null 2>&1; then
      echo "Error: ${INSTALL_DIR} is a git checkout and git is not installed, so its local changes cannot be checked; your checkout was left untouched." >&2
      exit 1
    fi
    if ! is_aiand_cli_package "${INSTALL_DIR}/package.json"; then
      echo "Error: ${INSTALL_DIR} is not an aiand checkout; your checkout was left untouched. Move or remove it and re-run the installer." >&2
      exit 1
    fi
    # A release replaces the checkout wholesale, so it may only replace one the
    # installer made: a developer's own clone at AIAND_DIR has no marker and
    # is not the default install directory. (Uninstall asks the same.)
    if [[ "${mode}" == "release" ]] && ! is_installer_owned "${INSTALL_DIR}"; then
      echo "Error: ${INSTALL_DIR} is a git checkout the installer did not create (it has no installer ownership marker); your checkout was left untouched. Point AIAND_DIR at another directory, or move it and re-run the installer." >&2
      exit 1
    fi
    # The marker is excluded explicitly too: installs from before it was
    # written to .git/info/exclude still carry it as an untracked file.
    if [[ -n "$(git -C "${INSTALL_DIR}" status --porcelain -- . ":(exclude)${OWNERSHIP_MARKER}" 2>/dev/null)" ]]; then
      echo "Error: ${INSTALL_DIR} has local changes; your checkout was left untouched. Commit, stash, or discard them and re-run the installer." >&2
      exit 1
    fi
    if [[ "${mode}" == "release" ]]; then
      # A release replaces the checkout wholesale: refuse when it carries
      # commits its upstream does not (as last fetched; no network here). A
      # branch with no upstream cannot be compared, so its commits count as
      # local: a failed rev-list is never read as "nothing ahead".
      local ahead
      if ! ahead="$(git -C "${INSTALL_DIR}" rev-list '@{upstream}..HEAD' 2>/dev/null)"; then
        echo "Error: ${INSTALL_DIR} is on a branch with no upstream, so its local commits cannot be checked; your checkout was left untouched. Move or remove it and re-run the installer." >&2
        exit 1
      fi
      if [[ -n "${ahead}" ]]; then
        echo "Error: ${INSTALL_DIR} has local commits; your checkout was left untouched. Move or remove it and re-run the installer." >&2
        exit 1
      fi
      return 0
    fi
    # Fetch (not pull): remotes update, the worktree stays exactly as it is.
    if ! git -C "${INSTALL_DIR}" fetch --quiet 2>/dev/null; then
      echo "Error: failed to fetch updates for ${INSTALL_DIR}; your checkout was left untouched." >&2
      exit 1
    fi
    # Fast-forward-only equivalent: refuse when live HEAD has diverged from
    # the remote tip (local commits ahead would be destroyed by the swap).
    # Never ancestor-check against the staging clone: `git clone --depth 1`
    # has no history of live HEAD, so that check would refuse every update.
    if ! git -C "${INSTALL_DIR}" merge-base --is-ancestor HEAD FETCH_HEAD 2>/dev/null; then
      echo "Error: ${INSTALL_DIR} has local commits; your checkout was left untouched. Move or remove it and re-run the installer." >&2
      exit 1
    fi
  elif [[ -e "${INSTALL_DIR}" && -n "$(ls -A "${INSTALL_DIR}" 2>/dev/null)" ]]; then
    # A release install has no .git: its marker and package name are what make
    # it ours to replace.
    if [[ -f "${INSTALL_DIR}/${OWNERSHIP_MARKER}" ]] && is_aiand_cli_package "${INSTALL_DIR}/package.json"; then
      return 0
    fi
    # A pre-existing non-empty directory (e.g. AIAND_DIR=~) must fail safely
    # instead of being wiped — even when it looks like an aiand checkout.
    if is_aiand_cli_package "${INSTALL_DIR}/package.json"; then
      echo "Error: ${INSTALL_DIR} already exists; your checkout was left untouched. Move or remove it and re-run the installer to reinstall from scratch." >&2
    else
      echo "Error: ${INSTALL_DIR} is not an aiand checkout; cloning into it failed safely" >&2
    fi
    exit 1
  fi
}

# Stage 3, clone path (development only): verify the live INSTALL_DIR may be
# replaced, then clone SOURCE into a staging sibling. Sets STAGING_DIR on
# success; any failure exits 1 with the old install untouched.
clone_to_staging() {
  if ! is_allowlisted_source "${SOURCE}"; then
    echo "error: AIAND_SOURCE is not an allowlisted https://github.com/aiandlabs/aiand-cli URL" >&2
    exit 1
  fi
  check_install_dir_replaceable clone

  mkdir -p "$(dirname "${INSTALL_DIR}")"
  STAGING_DIR="$(mktemp -d "$(dirname "${INSTALL_DIR}")/.cli-staging-$$-XXXXXX")"
  if ! git clone --quiet --depth 1 -- "${SOURCE}" "${STAGING_DIR}"; then
    echo "error: failed to clone ${SOURCE}; the existing installation was left unchanged." >&2
    exit 1
  fi
  mark_installer_owned "${STAGING_DIR}"
}

# The release helper, run by Node. install.ps1 embeds the same text between
# the same markers; scripts/install-behavior.mjs asserts they match.
write_release_helper() {
  cat >"$1" <<'AIAND_RELEASE_HELPER'
// aiand release fetch: install.sh and install.ps1 embed this file verbatim.
// Resolves the release, downloads the npm tarball, checks it against npm's
// sha512 and the release's SHA256SUMS, and unpacks it into outDir.
// The release files come from GitHub or a company download mirror; the
// tarball from npm's registry, or through npm itself when the npm config
// names another registry. --from=<dir> reads both from an offline bundle
// instead, with no network at all, checked against the bundle's SHA256SUMS.
// --channel=next resolves the build of main npm calls `next` instead, through
// the SHA256SUMS on the rolling `next` prerelease; the same two checks apply.
// Usage: node fetch-release.cjs <releases-url|--from=<dir>> <npm-registry|npm-config> <out-dir> [version] [--installed=<version>] [--channel=stable|next] [--sums-sha256=<hex>]
"use strict";
const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const tls = require("tls");
const zlib = require("zlib");

// A company that inspects HTTPS installs its root in the OS certificate store,
// which Node reads only when asked. The tls calls below came in Node 22.19;
// the CLI itself needs 22.21, but this helper also runs on the older Node the
// installer accepts, which keeps its own roots and NODE_EXTRA_CA_CERTS. On
// Linux the store is the distribution's bundle, read here directly: Node's
// own read follows SSL_CERT_FILE and SSL_CERT_DIR, which a project's
// environment can set (the same rule as the CLI's src/cli/system-ca.ts).
const LINUX_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/pki/tls/cacert.pem",
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
  "/etc/ssl/cert.pem",
];
function systemCertificates() {
  if (process.platform !== "linux") return tls.getCACertificates("system");
  for (const bundle of LINUX_BUNDLES) {
    let text;
    try {
      text = fs.readFileSync(bundle, "utf8");
    } catch {
      continue;
    }
    return text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  }
  return [];
}
if (
  process.env.AIAND_SYSTEM_CA !== "0" &&
  typeof tls.getCACertificates === "function" &&
  typeof tls.setDefaultCACertificates === "function"
) {
  try {
    const current = tls.getCACertificates("default");
    const known = new Set(current.map((pem) => pem.replace(/\s+/g, "")));
    const added = systemCertificates().filter((pem) => !known.has(pem.replace(/\s+/g, "")));
    if (added.length > 0) tls.setDefaultCACertificates([...current, ...added]);
  } catch {
    // An unreadable store leaves Node's own roots, as before.
  }
}
// Verification codes for a chain that ends at a root this computer does not trust.
const UNTRUSTED = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_UNTRUSTED",
]);

const DEFAULT_RELEASES = "https://github.com/aiandlabs/aiand-cli/releases";
const DEFAULT_REGISTRY = "https://registry.npmjs.org";
// The registry argument that means "whatever the npm config says".
const NPM_CONFIG = "npm-config";
// A registry override passed in directly exists for the installer tests'
// loopback double; a company registry is read from the npm config instead.
const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9][0-9]{0,4}))?(?:\/.*)?$/;
const HTTPS_MIRROR =
  /^https:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?|\[[0-9A-Fa-f:]+\])(?::([1-9][0-9]{0,4}))?(?:\/.*)?$/;
function isAllowedLoopback(value) {
  if (!/^[\x21-\x7e]+$/.test(value) || /[?#\\]/.test(value)) return false;
  const match = LOOPBACK.exec(value);
  return match !== null && (match[1] === undefined || Number(match[1]) <= 65535);
}
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
// Size limits, checked while the body streams so an oversized one is stopped at
// the limit instead of after it has all been downloaded. A release tarball is
// a few hundred KiB, so each limit is far above anything real.
const MIB = 1024 * 1024;
const MAX_METADATA_BYTES = 4 * MIB; // SHA256SUMS and npm's version manifest
const MAX_TARBALL_BYTES = 16 * MIB; // the compressed npm tarball
const MAX_UNPACKED_BYTES = 64 * MIB; // what it may unpack to
// The first release published with a SHA256SUMS. A SHA256SUMS naming anything
// older was not made by the release process, so no install is steered to an
// older version through it.
const FIRST_SUMS_RELEASE = "0.8.0";

// Tar entry names, npm manifest fields and URLs are server text: drop terminal
// escape sequences and any other control character before they reach a terminal.
const CONTROL =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -\/]*[@-~]?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b.?|[\x00-\x1f\x7f-\x9f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;
function fail(message) {
  process.stderr.write(`error: ${String(message).replace(CONTROL, " ")}\n`);
  process.exit(1);
}

const [sourceArg = "", registryArg = "", outDir = "", ...rest] = process.argv.slice(2);
let pinned = "";
let installed = "";
let channel = "stable";
let sumsPin = "";
for (const arg of rest) {
  if (arg.startsWith("--installed=")) installed = arg.slice("--installed=".length);
  else if (arg.startsWith("--channel=")) channel = arg.slice("--channel=".length);
  else if (arg.startsWith("--sums-sha256=")) sumsPin = arg.slice("--sums-sha256=".length).toLowerCase();
  else pinned = arg;
}
const next = channel === "next";
if (channel !== "stable" && !next) fail(`unknown channel ${channel}; use stable or next`);
if (next && pinned) fail(`AIAND_VERSION=${pinned} picks a release, and --channel next picks the latest build of main; use one of them`);
const fromDir = sourceArg.startsWith("--from=") ? sourceArg.slice("--from=".length) : "";
if (next && fromDir) fail("--from installs an offline bundle, and --channel next picks the latest build of main; use one of them");
const releases = fromDir ? "" : sourceArg.replace(/\/+$/, "");
// SHA256SUMS is what every install is checked against, so its source must be
// GitHub, https (same rule as src/policy.ts), or the tests' loopback double;
// credentials in the URL would end up in every error message.
function allowedDownloadBase(value) {
  if (value === DEFAULT_RELEASES || isAllowedLoopback(value)) return true;
  if (!/^[\x21-\x7e]+$/.test(value) || /[?#\\]/.test(value)) return false;
  const match = HTTPS_MIRROR.exec(value);
  return match !== null && (match[1] === undefined || Number(match[1]) <= 65535);
}
if (!fromDir && !allowedDownloadBase(releases)) {
  fail(`the download base ${releases} is not allowed; use an https:// URL with no user name, password, query or fragment`);
}
if (sumsPin && !/^[0-9a-f]{64}$/.test(sumsPin)) fail(`AIAND_SUMS_SHA256=${sumsPin} is not a sha256 (64 hex digits)`);
if (!outDir || !fs.statSync(outDir, { throwIfNoEntry: false })?.isDirectory()) {
  fail(`staging directory ${outDir} does not exist`);
}
if (pinned && !VERSION.test(pinned)) fail(`AIAND_VERSION=${pinned} is not a version like 1.2.3`);

// npm's own CLI, next to the Node running this: the official installers,
// nvm, nvm-windows, Volta, fnm and Homebrew all lay it out one of these two ways.
function npmCli() {
  const bin = path.dirname(process.execPath);
  for (const candidate of [
    path.join(bin, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return "";
}
// npm and whatever it runs never see the ai& session key, the secret
// store's master key or any other AIAND_ variable: npm needs none of them,
// and a registry or .npmrc is not the user's to trust with them.
function npmEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^aiand_/i.test(key)) env[key] = value;
  }
  return env;
}
function runNpm(args, cwd) {
  const cli = npmCli();
  if (!cli) return null;
  return childProcess.spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 300000,
    // npm's own update check would be one more request to the registry.
    env: { ...npmEnv(), npm_config_update_notifier: "false", npm_config_fund: "false" },
  });
}
// The registry npm would install @aiand/cli from: the @aiand scope's
// registry when the npm config sets one, else its registry. Empty when npm
// is not there to ask and no npm_config_registry is set either.
function npmConfigRegistry() {
  const asked = runNpm(["config", "get", "@aiand:registry", "registry"], os.tmpdir());
  if (asked === null) {
    return (process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || "").trim();
  }
  if (asked.error || asked.status !== 0) {
    fail(`could not read the npm registry from the npm config (npm config get registry): ${String(asked.error?.message || asked.stderr || `exit ${asked.status}`).trim()}`);
  }
  const values = {};
  for (const line of String(asked.stdout).split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0) values[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  const scoped = values["@aiand:registry"];
  return scoped && scoped !== "undefined" && scoped !== "null" ? scoped : (values.registry ?? "");
}
// Through npm, the tarball comes with everything the npm config holds for that
// registry: its credentials, proxy and CA settings.
let registry = "";
let viaNpm = false;
if (!fromDir) {
  if (registryArg === NPM_CONFIG) {
    const configured = npmConfigRegistry().replace(/\/+$/, "");
    if (configured && configured !== DEFAULT_REGISTRY) {
      registry = configured;
      viaNpm = true;
      process.stderr.write(`note: using the npm registry ${registry.replace(CONTROL, " ")} from your npm config\n`);
    } else {
      registry = DEFAULT_REGISTRY;
    }
  } else {
    registry = registryArg.replace(/\/+$/, "");
    if (registry !== DEFAULT_REGISTRY && !isAllowedLoopback(registry)) {
      fail(`the npm registry ${registry} is not allowed; set a company registry in the npm config (npm config set registry <url>) instead`);
    }
  }
}

// Semver precedence for the versions VERSION accepts: numeric core first, a
// prerelease below its release, prerelease identifiers left to right.
function compareVersions(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v);
    return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
  if (x.pre.length === 0 || y.pre.length === 0) return Math.sign(y.pre.length - x.pre.length);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pNum = /^\d+$/.test(p);
    const qNum = /^\d+$/.test(q);
    if (pNum && qNum) {
      if (Number(p) !== Number(q)) return Number(p) < Number(q) ? -1 : 1;
    } else if (pNum !== qNum) {
      return pNum ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}
function refuseBelowFloor(version, where) {
  if (compareVersions(version, FIRST_SUMS_RELEASE) < 0) {
    fail(`${where} names @aiand/cli ${version}, older than ${FIRST_SUMS_RELEASE}, the first release published with a SHA256SUMS. Releases before it cannot be verified, so the installer refuses them; install @aiand/cli ${FIRST_SUMS_RELEASE} or newer.`);
  }
}
if (pinned) refuseBelowFloor(pinned, "AIAND_VERSION");

function tooLarge(url, limit) {
  fail(`${url} is larger than ${limit / MIB} MiB, which no @aiand/cli release is; stopped downloading it and installed nothing`);
}
async function get(url, limit) {
  let response;
  try {
    response = await fetch(url, {
      headers: { "user-agent": "aiand-installer" },
      signal: AbortSignal.timeout(120000),
    });
  } catch (error) {
    if (UNTRUSTED.has(error?.cause?.code)) {
      fail(`could not reach ${url}: its certificate is not trusted on this computer (${error.cause.code}). On a network that inspects HTTPS, the company's root certificate must be in the system certificate store; or set NODE_EXTRA_CA_CERTS to a PEM file holding it. Do not turn certificate checks off.`);
    }
    fail(`could not reach ${url}: ${error?.cause?.message ?? error?.message ?? error}${releases === DEFAULT_RELEASES && url.startsWith(`${DEFAULT_RELEASES}/`) ? ". If this network reaches GitHub only through a company mirror, run the installer with --mirror <url>, or ask IT to set the downloadMirror managed policy" : ""}`);
  }
  if (Number(response.headers.get("content-length") ?? 0) > limit) tooLarge(url, limit);
  const chunks = [];
  let received = 0;
  try {
    for await (const chunk of response.body ?? []) {
      received += chunk.length;
      if (received > limit) tooLarge(url, limit);
      chunks.push(chunk);
    }
  } catch (error) {
    fail(`could not finish downloading ${url}: ${error?.cause?.message ?? error?.message ?? error}`);
  }
  return { status: response.status, body: Buffer.concat(chunks) };
}

// npm tarballs are ustar, with pax or GNU long-name records for long paths.
// Only regular files and directories under package/ are accepted: a link,
// an absolute path, or a .. segment aborts the install.
function unpack(tar, destination) {
  const root = path.resolve(destination);
  let offset = 0;
  let longName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, end) => {
      const raw = header.subarray(start, end);
      const nul = raw.indexOf(0);
      return raw.subarray(0, nul === -1 ? raw.length : nul).toString("utf8");
    };
    const size = Number.parseInt(field(124, 136).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) fail("the release tarball is corrupt");
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const prefix = field(257, 262) === "ustar" ? field(345, 500) : "";
    let name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (body.length !== size) fail("the release tarball is truncated");
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
      longName = match ? match[1] : longName;
      continue;
    }
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (type === "g") continue;
    if (longName !== null) {
      name = longName;
      longName = null;
    }
    if (!name.startsWith("package/")) fail(`the release tarball holds ${name} outside package/`);
    const parts = name.slice("package/".length).split("/").filter((p) => p !== "" && p !== ".");
    if (parts.some((p) => p === ".." || p.includes("\\") || p.includes(":"))) {
      fail(`the release tarball holds an unsafe path: ${name}`);
    }
    if (parts.length === 0) continue;
    const target = path.join(root, ...parts);
    if (!target.startsWith(root + path.sep)) fail(`the release tarball holds an unsafe path: ${name}`);
    if (type === "5") {
      fs.mkdirSync(target, { recursive: true });
    } else if (type === "0" || type === "7") {
      const mode = Number.parseInt(field(100, 108).trim() || "644", 8) & 0o111 ? 0o755 : 0o644;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body, { mode, flag: "wx" });
    } else {
      fail(`the release tarball holds ${name} of type ${type}; only files and directories are allowed`);
    }
  }
}

// Best effort and never fatal: only used to explain an install that is behind npm.
async function latestOnNpm() {
  try {
    const response = await fetch(`${registry}/@aiand%2fcli/${next ? "next" : "latest"}`, {
      headers: { "user-agent": "aiand-installer" },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200) return "";
    const found = (await response.json())?.version;
    return typeof found === "string" && VERSION.test(found) ? found : "";
  } catch {
    return "";
  }
}

// The tarball from npm's public registry (or the tests' double), checked
// against the sha512 in npm's manifest for that version.
async function registryTarball(version) {
  const metaUrl = `${registry}/@aiand%2fcli/${version}`;
  const meta = await get(metaUrl, MAX_METADATA_BYTES);
  if (meta.status === 404) fail(`@aiand/cli@${version} is not on the npm registry (${metaUrl})`);
  if (meta.status !== 200) fail(`${metaUrl} returned HTTP ${meta.status}`);
  let manifest;
  try {
    manifest = JSON.parse(meta.body.toString("utf8"));
  } catch {
    fail(`${metaUrl} did not return JSON`);
  }
  if (manifest?.name !== "@aiand/cli" || manifest?.version !== version) {
    fail(`${metaUrl} describes ${manifest?.name}@${manifest?.version}, not @aiand/cli@${version}`);
  }
  const tarballUrl = `${registry}/@aiand/cli/-/cli-${version}.tgz`;
  if (manifest.dist?.tarball !== tarballUrl) {
    fail(`npm lists the tarball at ${manifest.dist?.tarball}, not ${tarballUrl}`);
  }
  const integrity = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(String(manifest.dist?.integrity ?? ""));
  if (!integrity) fail(`npm lists no sha512 integrity for @aiand/cli@${version}`);

  const tarball = await get(tarballUrl, MAX_TARBALL_BYTES);
  if (tarball.status !== 200) fail(`${tarballUrl} returned HTTP ${tarball.status}`);
  const sha512 = crypto.createHash("sha512").update(tarball.body).digest("base64");
  if (sha512 !== integrity[1]) {
    fail(`integrity check failed: the tarball does not match npm's sha512 for @aiand/cli@${version}`);
  }
  return tarball.body;
}

// The tarball in the offline bundle. There is no npm manifest offline, so the
// bundle's SHA256SUMS is the one check (and AIAND_SUMS_SHA256 pins that file).
function bundleTarball(version) {
  const name = `aiand-cli-${version}.tgz`;
  const file = readBundleFile(name, MAX_TARBALL_BYTES);
  if (file.status !== 200) fail(`the offline bundle at ${fromDir} has no ${name}, which its SHA256SUMS lists`);
  return file.body;
}

// A file of the offline bundle, shaped like a download: a regular file only
// (a link could point anywhere), 404 when the bundle has none.
function readBundleFile(name, limit) {
  const file = path.join(fromDir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return { status: 404, body: Buffer.alloc(0) };
  if (stat.size > limit) tooLarge(file, limit);
  return { status: 200, body: fs.readFileSync(file) };
}

// `npm pack` fetches the exact version through the npm config, and `npm view`
// reads the registry's `dist.integrity` so the downloaded bytes are checked
// against what the registry lists before SHA256SUMS is checked below.
function packWithNpm(version) {
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), "aiand-npm-pack-"));
  try {
    const spec = `@aiand/cli@${version}`;
    const packed = runNpm(["pack", spec, "--json", "--ignore-scripts", "--pack-destination", destination], destination);
    if (packed === null) {
      fail(`your npm config names the registry ${registry}, but npm was not found next to Node (${process.execPath}) to fetch ${spec} from it`);
    }
    if (packed.error || packed.status !== 0) {
      const detail = String(packed.stderr || packed.error?.message || "").trim().split(/\r?\n/).slice(-6).join("\n");
      fail(`npm could not fetch ${spec} from ${registry} (npm pack exited with ${packed.status ?? packed.error?.code}). Nothing falls back to the public registry. Check that the registry mirrors @aiand/cli, or install from an offline bundle.\n${detail}`);
    }
    let report;
    try {
      report = JSON.parse(packed.stdout)[0];
    } catch {
      fail(`npm pack ${spec} did not report what it fetched`);
    }
    if (report?.name !== "@aiand/cli" || report?.version !== version) {
      fail(`npm fetched ${report?.name}@${report?.version} from ${registry}, not ${spec}`);
    }
    const file = path.join(destination, path.basename(String(report.filename ?? "")));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) fail(`npm pack ${spec} wrote no tarball`);
    if (stat.size > MAX_TARBALL_BYTES) tooLarge(file, MAX_TARBALL_BYTES);
    const body = fs.readFileSync(file);
    const viewed = runNpm(["view", spec, "dist.integrity", "--json"], destination);
    if (viewed === null || viewed.error || viewed.status !== 0) {
      const detail = String(viewed?.stderr || viewed?.error?.message || "").trim().split(/\r?\n/).slice(-6).join("\n");
      fail(`npm could not read dist.integrity for ${spec} from ${registry} (npm view exited with ${viewed?.status ?? viewed?.error?.code}).\n${detail}`);
    }
    let listedIntegrity = "";
    try {
      const raw = String(viewed.stdout ?? "").trim();
      listedIntegrity = raw ? JSON.parse(raw) : "";
    } catch {
      fail(`npm view ${spec} dist.integrity did not report JSON`);
    }
    const integrity = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(typeof listedIntegrity === "string" ? listedIntegrity : "");
    if (!integrity) fail(`npm lists no sha512 integrity for ${spec} from ${registry}`);
    if (crypto.createHash("sha512").update(body).digest("base64") !== integrity[1]) {
      fail(`integrity check failed: the tarball does not match the sha512 ${registry} lists for ${spec}`);
    }
    return body;
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
}

(async () => {
  const sumsUrl = fromDir
    ? path.join(fromDir, "SHA256SUMS")
    : pinned
      ? `${releases}/download/v${pinned}/SHA256SUMS`
      : next
        ? `${releases}/download/next/SHA256SUMS`
        : `${releases}/latest/download/SHA256SUMS`;
  const sumsName = fromDir
    ? "the offline bundle's SHA256SUMS"
    : next
      ? "the next prerelease's SHA256SUMS"
      : null;
  const resolved = next ? "the next build" : "the latest release";
  const sums = fromDir ? readBundleFile("SHA256SUMS", MAX_METADATA_BYTES) : await get(sumsUrl, MAX_METADATA_BYTES);
  if (sums.status === 404 && fromDir) fail(`the offline bundle at ${fromDir} has no SHA256SUMS`);
  if (sums.status === 404 && next) {
    fail(`no build of main is published yet (${sumsUrl} returned 404). Install the latest release instead: leave out --channel next.`);
  }
  if (sums.status === 404) {
    fail(
      pinned
        ? `release v${pinned} was not found, or has no SHA256SUMS (${sumsUrl}). Pick a published release at ${DEFAULT_RELEASES}, or install from npm meanwhile: npm install -g @aiand/cli@${pinned}`
        : `no published release was found (${sumsUrl} returned 404). The installer installs released versions only, and a release carries a SHA256SUMS only from 0.8.0 on. Until one is out, install from npm instead: npm install -g @aiand/cli`,
    );
  }
  if (sums.status === 403 || sums.status === 429) {
    fail(
      releases === DEFAULT_RELEASES || isAllowedLoopback(releases)
        ? `GitHub refused ${sumsUrl} (HTTP ${sums.status}, likely a rate limit). Wait a few minutes and run the installer again.`
        : `the download mirror refused ${sumsUrl} (HTTP ${sums.status}). Check that it allows reading the ai& CLI releases without signing in.`,
    );
  }
  if (sums.status !== 200) fail(`${sumsUrl} returned HTTP ${sums.status}`);
  if (sumsPin) {
    const actualSums = crypto.createHash("sha256").update(sums.body).digest("hex");
    if (actualSums !== sumsPin) {
      fail(`integrity check failed: ${sumsUrl} has sha256 ${actualSums}, not the ${sumsPin} AIAND_SUMS_SHA256 expects`);
    }
  }
  const listed = [];
  for (const line of sums.body.toString("utf8").split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *]aiand-cli-(\S+)\.tgz$/.exec(line.trim());
    if (match) listed.push({ sha256: match[1], version: match[2] });
  }
  if (listed.length !== 1) {
    fail(`${sumsUrl} must list exactly one aiand-cli-<version>.tgz; it lists ${listed.length}`);
  }
  const { sha256, version } = listed[0];
  if (!VERSION.test(version)) fail(`${sumsUrl} names an invalid version ${version}`);
  if (pinned && version !== pinned) fail(`${sumsUrl} lists aiand-cli-${version}.tgz, not ${pinned}`);
  refuseBelowFloor(version, sumsUrl);
  // The next prerelease names builds of main only, never a release.
  if (next && !/^\d+\.\d+\.\d+-next\.[0-9A-Za-z.]+$/.test(version)) {
    fail(`${sumsUrl} names ${version}, which is not a build of main`);
  }
  // Installing an older release than the one in place is a downgrade: allowed
  // only when AIAND_VERSION names it, never because a SHA256SUMS says so.
  if (!pinned && VERSION.test(installed) && compareVersions(version, installed) < 0) {
    fail(`${resolved} is ${version}, older than the installed ${installed}. Refusing to downgrade; ${next ? "wait for a newer build of main, or " : ""}set AIAND_VERSION=${next ? "<release>" : version} to install ${next ? "a release" : "it"} on purpose.`);
  }

  const tarballBody = fromDir
    ? bundleTarball(version)
    : viaNpm
      ? packWithNpm(version)
      : await registryTarball(version);
  const actual256 = crypto.createHash("sha256").update(tarballBody).digest("hex");
  if (actual256 !== sha256) {
    fail(`integrity check failed: the tarball does not match the sha256 in ${sumsName ?? `the v${version} release's SHA256SUMS`}`);
  }
  let tar;
  try {
    tar = zlib.gunzipSync(tarballBody, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (error) {
    fail(error?.code === "ERR_BUFFER_TOO_LARGE" ? `the release tarball unpacks to more than ${MAX_UNPACKED_BYTES / MIB} MiB, which no @aiand/cli release does` : "the release tarball is corrupt");
  }
  unpack(tar, outDir);
  // The update notice reads npm's latest dist-tag, this installer the latest
  // GitHub release. While npm is ahead (publish done, release not out yet) an
  // update would look like a no-op that the notice contradicts; say why. The
  // next channel compares npm's `next` with the next prerelease the same way.
  if (!pinned && !fromDir && !viaNpm) {
    const npmLatest = await latestOnNpm();
    if (npmLatest && compareVersions(npmLatest, version) > 0) {
      process.stderr.write(
        next
          ? `note: ${installed === version ? `already up to date at ${version}; ` : ""}npm's next is @aiand/cli ${npmLatest}, but the next prerelease on GitHub does not name it yet, so this installs ${version}. Run the update again in a few minutes.\n`
          : `note: ${installed === version ? `already up to date at ${version}; ` : ""}npm shows @aiand/cli ${npmLatest}, but its GitHub release is not out yet, so this installs ${version}. Run the update again once the release is published.\n`,
      );
    }
  }
  process.stdout.write(`${version}\n`);
})().catch((error) => fail(error?.message ?? String(error)));
AIAND_RELEASE_HELPER
}

# The first "version" key, or nothing. Bash, not node: verify already spawns
# node to run the CLI, and this read happens again for the installed copy.
# Leftmost match, so a one-line package.json whose later object also has
# "version" cannot win. A missing file is empty, not a failed install.
package_json_version() {
  local line
  [[ -f "${1:-}" ]] || return 0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" =~ \"version\"[[:space:]]*:[[:space:]]*\"([^\"]*)\" ]]; then
      printf '%s\n' "${BASH_REMATCH[1]}"
      return 0
    fi
  done < "$1"
  return 0
}

# The version of the aiand install at INSTALL_DIR, or nothing when there is
# none. The release helper refuses to go below it unless AIAND_VERSION says so.
installed_version() {
  local pkg="${INSTALL_DIR}/package.json"
  is_aiand_cli_package "${pkg}" || return 0
  package_json_version "${pkg}"
}

# Point FROM_DIR at the offline bundle FROM_PATH names: a directory, or a
# .tar.gz or .zip unpacked into DOWNLOAD_DIR. Its SHA256SUMS sits at the top
# or in the one directory the archive holds. Nothing in it is trusted yet:
# every file used is checked against that SHA256SUMS before it is staged.
prepare_offline_bundle() {
  local from="${FROM_PATH}" dir unpacked entries
  if [[ -d "${from}" ]]; then
    dir="${from}"
  elif [[ -f "${from}" ]]; then
    unpacked="${DOWNLOAD_DIR}/bundle"
    mkdir -p "${unpacked}"
    case "${from}" in
      *.tar.gz | *.tgz)
        if ! tar -xzf "${from}" -C "${unpacked}"; then
          prebuilt_error "could not unpack the offline bundle ${from}; the existing installation was left unchanged."
          exit 1
        fi
        ;;
      *.zip)
        # Git Bash and Linux have unzip more often than a tar that reads zip;
        # macOS and Windows tar (bsdtar) read zip too.
        if command -v unzip >/dev/null 2>&1; then
          unzip -q "${from}" -d "${unpacked}" || {
            prebuilt_error "could not unpack the offline bundle ${from}; the existing installation was left unchanged."
            exit 1
          }
        elif ! tar -xf "${from}" -C "${unpacked}"; then
          prebuilt_error "could not unpack the offline bundle ${from} (it needs unzip, or a tar that reads zip); the existing installation was left unchanged."
          exit 1
        fi
        ;;
      *)
        prebuilt_error "${from} is not an offline bundle (.tar.gz or .zip) or a directory; the existing installation was left unchanged."
        exit 1
        ;;
    esac
    dir="${unpacked}"
  else
    prebuilt_error "there is no offline bundle at ${from}; the existing installation was left unchanged."
    exit 1
  fi
  if [[ ! -f "${dir}/SHA256SUMS" ]]; then
    entries=("${dir}"/*)
    if [[ ${#entries[@]} -eq 1 && -d "${entries[0]}" && ! -L "${entries[0]}" && -f "${entries[0]}/SHA256SUMS" ]]; then
      dir="${entries[0]}"
    else
      prebuilt_error "the offline bundle ${from} has no SHA256SUMS; the existing installation was left unchanged."
      exit 1
    fi
  fi
  FROM_DIR="$(cd "${dir}" && pwd -P)"
  log "Installing from the offline bundle at ${from}; nothing is downloaded"
}

# Stage 3, release path: resolve the release, then download, verify, and
# unpack it into a staging sibling. Sets STAGING_DIR and RELEASE_VERSION;
# any failure exits 1 with the old install untouched.
RELEASE_VERSION=""
fetch_release_to_staging() {
  check_install_dir_replaceable release
  mkdir -p "$(dirname "${INSTALL_DIR}")"
  STAGING_DIR="$(mktemp -d "$(dirname "${INSTALL_DIR}")/.cli-staging-$$-XXXXXX")"
  DOWNLOAD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aiand-release-XXXXXX")"
  write_release_helper "${DOWNLOAD_DIR}/fetch-release.cjs"
  local args=("${RELEASES_URL}" "${NPM_REGISTRY}" "${STAGING_DIR}")
  if [[ -n "${FROM_PATH}" ]]; then
    prepare_offline_bundle
    args=("--from=${FROM_DIR}" "${NPM_REGISTRY}" "${STAGING_DIR}")
  fi
  if [[ -n "${AIAND_VERSION:-}" ]]; then
    args+=("${AIAND_VERSION}")
  fi
  local installed
  installed="$(installed_version)"
  if [[ -n "${installed}" ]]; then
    args+=("--installed=${installed}")
  fi
  if [[ "${CHANNEL}" == next ]]; then
    args+=("--channel=next")
  fi
  if [[ -n "${SUMS_PIN}" ]]; then
    args+=("--sums-sha256=${SUMS_PIN}")
  fi
  if ! RELEASE_VERSION="$(node "${DOWNLOAD_DIR}/fetch-release.cjs" "${args[@]}")" || [[ -z "${RELEASE_VERSION}" ]]; then
    echo "error: no verified release was installed; the existing installation was left unchanged." >&2
    exit 1
  fi
  if ! is_aiand_cli_package "${STAGING_DIR}/package.json"; then
    echo "error: the v${RELEASE_VERSION} tarball is not @aiand/cli; the existing installation was left unchanged." >&2
    exit 1
  fi
  if [[ -n "${FROM_DIR}" ]]; then
    log "Verified @aiand/cli ${RELEASE_VERSION} against the offline bundle's SHA256SUMS"
  elif [[ "${CHANNEL}" == next ]]; then
    log "Verified @aiand/cli ${RELEASE_VERSION} against npm's sha512 and the next prerelease's SHA256SUMS"
  else
    log "Verified @aiand/cli ${RELEASE_VERSION} against npm's sha512 and the release's SHA256SUMS"
  fi
  mark_installer_owned "${STAGING_DIR}"
}

# Release text and environment overrides can contain terminal controls. Keep
# them out of diagnostics even when this route has no Node runtime available.
# What goes: C0, DEL, C1, the bidi controls, U+2028/2029, tag characters and
# the invisible format characters that could hide or reorder text.
prebuilt_error() {
  printf 'error: %s\n' "$(prebuilt_terminal_text "$1")" >&2
}

# Text that is safe to print in this locale. prebuilt_printable_utf8 checks
# it byte by byte in every locale (macOS's /bin/bash 3.2 matches a
# [$'\x7f'-$'\x9f'] range against ordinary letters, and mangles the
# characters around a malformed byte in pattern replacement), so the
# invisible characters go however the terminal decodes. Outside UTF-8, every
# byte from 0x80 to 0x9f can be a C1 control as well, so those go too; that
# also breaks up the multibyte characters left, into printable bytes.
prebuilt_terminal_text() {
  local text probe=$'\xc3\xa9'
  text="$(prebuilt_printable_utf8 "$1")"
  if ((${#probe} != 1)); then
    text="${text//[[:cntrl:]$'\x80'-$'\x9f']/ }"
  fi
  printf '%s' "${text}"
}

# Keeps printable ASCII and well-formed UTF-8 (no overlong forms, surrogates
# or code points past U+10FFFF) other than the characters prebuilt_error
# drops; each other byte, or each dropped character, becomes a space. No range
# starts at 0x01 or ends at 0x7f, which bash 3.2 uses to quote patterns.
prebuilt_printable_utf8() {
  local LC_ALL=C rest="$1" out='' match re dropped
  re=$'^([ -~]+|\xc2[\xa0-\xbf]|[\xc3-\xdf][\x80-\xbf]'
  re+=$'|\xe0[\xa0-\xbf][\x80-\xbf]|[\xe1-\xec\xee\xef][\x80-\xbf][\x80-\xbf]|\xed[\x80-\x9f][\x80-\xbf]'
  re+=$'|\xf0[\x90-\xbf][\x80-\xbf][\x80-\xbf]|[\xf1-\xf3][\x80-\xbf][\x80-\xbf][\x80-\xbf]|\xf4[\x80-\x8f][\x80-\xbf][\x80-\xbf])'
  # U+00AD, U+034F, U+061C, U+115F-U+1160, U+17B4-U+17B5, U+180B-U+180F,
  # U+200B-U+200F, U+2028-U+202E, U+2060-U+206F, U+3164, U+FE00-U+FE0F,
  # U+FEFF, U+FFA0, U+FFF9-U+FFFB, U+1D173-U+1D17A, U+E0000-U+E0FFF.
  dropped=$'^(\xc2\xad|\xcd\x8f|\xd8\x9c|\xe1\x85[\x9f\xa0]|\xe1\x9e[\xb4\xb5]|\xe1\xa0[\x8b-\x8f]'
  dropped+=$'|\xe2\x80[\x8b-\x8f\xa8-\xae]|\xe2\x81[\xa0-\xaf]|\xe3\x85\xa4|\xef\xb8[\x80-\x8f]'
  dropped+=$'|\xef\xbb\xbf|\xef\xbe\xa0|\xef\xbf[\xb9-\xbb]|\xf0\x9d\x85[\xb3-\xba]|\xf3\xa0[\x80-\xbf][\x80-\xbf])$'
  while [[ -n "${rest}" ]]; do
    if [[ "${rest}" =~ ${re} ]]; then
      match="${BASH_REMATCH[1]}"
      rest="${rest:${#match}}"
      if [[ "${match}" =~ ${dropped} ]]; then
        out+=' '
      else
        out+="${match}"
      fi
    else
      out+=' '
      rest="${rest:1}"
    fi
  done
  printf '%s' "${out}"
}

# The executable name established by scripts/build-prebuilt.mjs. Keep Node's
# platform spelling even though uname names these hosts differently.
prebuilt_asset_name() {
  local system arch
  system="$(uname -s)"
  arch="$(uname -m)"
  case "${system}" in
    Darwin)
      case "${arch}" in
        arm64 | aarch64) printf '%s\n' 'aiand-darwin-arm64'; return 0 ;;
        x86_64 | amd64) printf '%s\n' 'aiand-darwin-x64'; return 0 ;;
      esac
      ;;
    Linux)
      case "${arch}" in
        arm64 | aarch64) printf '%s\n' 'aiand-linux-arm64'; return 0 ;;
        x86_64 | amd64) printf '%s\n' 'aiand-linux-x64'; return 0 ;;
      esac
      ;;
    MINGW* | MSYS* | CYGWIN*)
      case "${arch}" in
        x86_64 | amd64 | AMD64) printf '%s\n' 'aiand-win32-x64.exe'; return 0 ;;
      esac
      ;;
  esac
  prebuilt_error "no prebuilt aiand executable supports ${system} ${arch}; the existing installation was left unchanged."
  return 1
}

# Print -1, 0, or 1 using the same semver precedence as the npm release helper.
prebuilt_compare_versions() {
  local a="$1" b="$2" a_pre="" b_pre="" i p q p_num q_num count
  local -a a_core b_core a_parts b_parts
  [[ "${a}" == *-* ]] && { a_pre="${a#*-}"; a="${a%%-*}"; }
  [[ "${b}" == *-* ]] && { b_pre="${b#*-}"; b="${b%%-*}"; }
  IFS=. read -r -a a_core <<<"${a}"
  IFS=. read -r -a b_core <<<"${b}"
  for i in 0 1 2; do
    if ((10#${a_core[$i]} < 10#${b_core[$i]})); then printf '%s\n' '-1'; return 0; fi
    if ((10#${a_core[$i]} > 10#${b_core[$i]})); then printf '%s\n' '1'; return 0; fi
  done
  if [[ -z "${a_pre}" && -n "${b_pre}" ]]; then printf '%s\n' '1'; return 0; fi
  if [[ -n "${a_pre}" && -z "${b_pre}" ]]; then printf '%s\n' '-1'; return 0; fi
  [[ -n "${a_pre}" ]] || { printf '%s\n' '0'; return 0; }
  IFS=. read -r -a a_parts <<<"${a_pre}"
  IFS=. read -r -a b_parts <<<"${b_pre}"
  count="${#a_parts[@]}"
  ((${#b_parts[@]} > count)) && count="${#b_parts[@]}"
  for ((i = 0; i < count; i++)); do
    if ((i >= ${#a_parts[@]})); then printf '%s\n' '-1'; return 0; fi
    if ((i >= ${#b_parts[@]})); then printf '%s\n' '1'; return 0; fi
    p="${a_parts[$i]}"
    q="${b_parts[$i]}"
    [[ "${p}" == "${q}" ]] && continue
    p_num=0
    q_num=0
    [[ "${p}" =~ ^[0-9]+$ ]] && p_num=1
    [[ "${q}" =~ ^[0-9]+$ ]] && q_num=1
    if ((p_num && q_num)); then
      if ((10#${p} < 10#${q})); then printf '%s\n' '-1'; return 0; fi
      if ((10#${p} > 10#${q})); then printf '%s\n' '1'; return 0; fi
    elif ((p_num != q_num)); then
      if ((p_num)); then printf '%s\n' '-1'; else printf '%s\n' '1'; fi
      return 0
    else
      local LC_ALL=C
      if [[ "${p}" < "${q}" ]]; then printf '%s\n' '-1'; else printf '%s\n' '1'; fi
      return 0
    fi
  done
  printf '%s\n' '0'
}

# curl writes at most $3 bytes of the body to $2; print its final HTTP status.
# 403 and 429 use the npm helper's existing rate-limit diagnostic.
download_prebuilt_file() {
  local url="$1" destination="$2" MAX_BYTES="$3" status curl_status=0 size=0
  if ! command -v curl >/dev/null 2>&1; then
    prebuilt_error 'Missing required command: curl'
    return 1
  fi
  status="$(curl -sS -L --max-time 120 --max-filesize "${MAX_BYTES}" -o "${destination}" -w '%{http_code}' "${url}")" || curl_status="$?"
  if [[ -f "${destination}" ]]; then
    size="$(wc -c <"${destination}")" || size=0
  fi
  if ((curl_status == 63 || size > MAX_BYTES)); then
    prebuilt_error "${url} is larger than $((MAX_BYTES / 1024 / 1024)) MiB, which no @aiand/cli release asset is; stopped downloading it and installed nothing"
    return 1
  fi
  if ((curl_status == 60)); then
    prebuilt_error "could not download ${url}: its certificate is not trusted on this computer. On a network that inspects HTTPS, the company's root certificate must be in the system certificate store. The existing installation was left unchanged."
    return 1
  fi
  if ((curl_status != 0)); then
    if [[ "${url}" == "${DEFAULT_RELEASES_URL}/"* ]]; then
      prebuilt_error "could not download ${url}; the existing installation was left unchanged. If this network reaches GitHub only through a company mirror, run the installer with --mirror <url>, or ask IT to set the downloadMirror managed policy."
    else
      prebuilt_error "could not download ${url}; the existing installation was left unchanged."
    fi
    return 1
  fi
  if [[ "${status}" == "403" || "${status}" == "429" ]]; then
    # The tests' loopback double stands in for GitHub.
    if [[ "${url}" == "${DEFAULT_RELEASES_URL}/"* || "${url}" =~ ^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/ ]]; then
      prebuilt_error "GitHub refused ${url} (HTTP ${status}, likely a rate limit). Wait a few minutes and run the installer again."
    else
      prebuilt_error "the download mirror refused ${url} (HTTP ${status}). Check that it allows reading the ai& CLI releases without signing in."
    fi
    return 1
  fi
  printf '%s\n' "${status}"
}

# The offline bundle's counterpart of download_prebuilt_file: copy $1 from the
# bundle to $2 and print 200, or print 404 when the bundle has no regular file
# by that name (a link could point anywhere).
copy_bundle_file() {
  local source="${FROM_DIR}/$1" destination="$2" MAX_BYTES="$3" size
  if [[ -L "${source}" || ! -f "${source}" ]]; then
    printf '%s\n' '404'
    return 0
  fi
  size="$(wc -c <"${source}")" || size=0
  size="${size//[[:space:]]/}"
  if ((size > MAX_BYTES)); then
    prebuilt_error "${source} is larger than $((MAX_BYTES / 1024 / 1024)) MiB, which no @aiand/cli release asset is; installed nothing"
    return 1
  fi
  if ! cp -- "${source}" "${destination}"; then
    prebuilt_error "could not read ${source}; the existing installation was left unchanged."
    return 1
  fi
  printf '%s\n' '200'
}

# A release file: downloaded from $4, or copied by name ($1) from the bundle.
get_prebuilt_file() {
  if [[ -n "${FROM_DIR}" ]]; then
    copy_bundle_file "$1" "$2" "$3"
  else
    download_prebuilt_file "$4" "$2" "$3"
  fi
}

allowed_loopback_url() {
  local LC_ALL=C
  local url="$1" port=""
  local loopback_re='^http://(127\.0\.0\.1|localhost|\[::1\])(:([1-9][0-9]{0,4}))?(/.*)?$'
  [[ "${url}" =~ ^[!-~]+$ ]] || return 1
  [[ "${url}" == *[?#\\]* ]] && return 1
  [[ "${url}" =~ ${loopback_re} ]] || return 1
  port="${BASH_REMATCH[3]}"
  [[ -z "${port}" ]] || ((10#${port} <= 65535))
}

# Bash counterpart of src/policy.ts's downloadMirror rule and the helper's
# allowedDownloadBase: GitHub, an https URL with no user name, password, query,
# fragment, whitespace, backslash or control characters, or the tests' loopback double.
allowed_download_base() {
  local LC_ALL=C
  local url="$1" port=""
  local host_re='([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*\.?|\[[0-9A-Fa-f:]+\])'
  local https_re="^https://${host_re}(:([1-9][0-9]{0,4}))?(/.*)?$"
  [[ "${url}" == "${DEFAULT_RELEASES_URL}" ]] && return 0
  allowed_loopback_url "${url}" && return 0
  [[ "${url}" =~ ^[!-~]+$ ]] || return 1
  [[ "${url}" == *[?#\\]* ]] && return 1
  [[ "${url}" =~ ${https_re} ]] || return 1
  port="${BASH_REMATCH[6]}"
  [[ -z "${port}" ]] || ((10#${port} <= 65535))
}

prebuilt_sha256() {
  local output
  if command -v sha256sum >/dev/null 2>&1; then
    output="$(sha256sum "$1")" || return 1
    printf '%s\n' "${output%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    output="$(shasum -a 256 "$1")" || return 1
    printf '%s\n' "${output%% *}"
  elif command -v openssl >/dev/null 2>&1; then
    output="$(openssl dgst -sha256 "$1")" || return 1
    printf '%s\n' "${output##* }"
  else
    echo "error: a SHA-256 utility (sha256sum or shasum) is required for a prebuilt install." >&2
    return 1
  fi
}

stop_prebuilt_install() {
  echo "error: no verified prebuilt release was installed; the existing installation was left unchanged." >&2
  exit 1
}

# Stage 3 when Node is absent or too old: resolve one release through its
# SHA256SUMS, then stage only bytes whose digests appear in that file.
fetch_prebuilt_to_staging() {
  check_install_dir_replaceable release
  mkdir -p "$(dirname "${INSTALL_DIR}")"
  STAGING_DIR="$(mktemp -d "$(dirname "${INSTALL_DIR}")/.cli-staging-$$-XXXXXX")"
  DOWNLOAD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aiand-release-XXXXXX")"

  local releases="${RELEASES_URL}" pinned="${AIAND_VERSION:-}" asset sums_url status
  local MAX_PREBUILT_METADATA_BYTES=$((4 * 1024 * 1024)) MAX_PREBUILT_ASSET_BYTES=$((256 * 1024 * 1024))
  local version_re='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
  while [[ "${releases}" == */ ]]; do releases="${releases%/}"; done
  if [[ -n "${FROM_PATH}" ]]; then
    prepare_offline_bundle
  elif ! allowed_download_base "${releases}"; then
    prebuilt_error "the download base ${releases} is not allowed; use an https:// URL with no user name, password, query or fragment"
    stop_prebuilt_install
  fi
  if [[ -n "${SUMS_PIN}" && ! "${SUMS_PIN}" =~ ^[0-9a-fA-F]{64}$ ]]; then
    prebuilt_error "AIAND_SUMS_SHA256=${SUMS_PIN} is not a sha256 (64 hex digits)"
    stop_prebuilt_install
  fi
  if [[ -n "${pinned}" && ! "${pinned}" =~ ${version_re} ]]; then
    prebuilt_error "AIAND_VERSION=${pinned} is not a version like 1.2.3"
    stop_prebuilt_install
  fi
  if [[ -n "${pinned}" ]] && (($(prebuilt_compare_versions "${pinned}" "0.8.0") < 0)); then
    prebuilt_error "AIAND_VERSION names @aiand/cli ${pinned}, older than 0.8.0, the first release published with a SHA256SUMS. Releases before it cannot be verified, so the installer refuses them; install @aiand/cli 0.8.0 or newer."
    stop_prebuilt_install
  fi
  if ! asset="$(prebuilt_asset_name)"; then stop_prebuilt_install; fi
  if [[ -n "${FROM_DIR}" ]]; then
    sums_url="${FROM_DIR}/SHA256SUMS"
  elif [[ -n "${pinned}" ]]; then
    sums_url="${releases}/download/v${pinned}/SHA256SUMS"
  else
    sums_url="${releases}/latest/download/SHA256SUMS"
  fi
  if ! status="$(get_prebuilt_file SHA256SUMS "${DOWNLOAD_DIR}/SHA256SUMS" "${MAX_PREBUILT_METADATA_BYTES}" "${sums_url}")"; then
    stop_prebuilt_install
  fi
  if [[ "${status}" == "404" ]]; then
    if [[ -n "${FROM_DIR}" ]]; then
      prebuilt_error "the offline bundle at ${FROM_DIR} has no SHA256SUMS"
    elif [[ -n "${pinned}" ]]; then
      prebuilt_error "release v${pinned} was not found, or has no SHA256SUMS (${sums_url}). Pick a published release at https://github.com/aiandlabs/aiand-cli/releases, or install from npm meanwhile: npm install -g @aiand/cli@${pinned}"
    else
      prebuilt_error "no published release was found (${sums_url} returned 404). The installer installs released versions only, and a release carries a SHA256SUMS only from 0.8.0 on. Until one is out, install from npm instead: npm install -g @aiand/cli"
    fi
    stop_prebuilt_install
  fi
  if [[ "${status}" != "200" ]]; then
    prebuilt_error "${sums_url} returned HTTP ${status}"
    stop_prebuilt_install
  fi
  if [[ -n "${SUMS_PIN}" ]]; then
    local sums_actual pin_lower
    pin_lower="$(printf '%s' "${SUMS_PIN}" | tr 'A-F' 'a-f')"
    if ! sums_actual="$(prebuilt_sha256 "${DOWNLOAD_DIR}/SHA256SUMS")" || [[ "${sums_actual}" != "${pin_lower}" ]]; then
      prebuilt_error "integrity check failed: ${sums_url} has sha256 ${sums_actual:-unknown}, not the ${pin_lower} AIAND_SUMS_SHA256 expects"
      stop_prebuilt_install
    fi
  fi

  local line file hash expected_sh='' expected_ps='' expected_asset='' version=''
  local tar_count=0 asset_count=0 sh_count=0 ps_count=0 comparison installed native_name script expected actual
  local sum_re='^([0-9a-f]{64}) [ *]([^[:space:]]+)$' tar_re='^aiand-cli-([^[:space:]]+)\.tgz$'
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    if [[ "${line}" =~ ${sum_re} ]]; then
      hash="${BASH_REMATCH[1]}"
      file="${BASH_REMATCH[2]}"
      if [[ "${file}" =~ ${tar_re} ]]; then
        version="${BASH_REMATCH[1]}"
        ((tar_count += 1))
      elif [[ "${file}" == "${asset}" ]]; then
        expected_asset="${hash}"
        ((asset_count += 1))
      elif [[ "${file}" == "install.sh" ]]; then
        expected_sh="${hash}"
        ((sh_count += 1))
      elif [[ "${file}" == "install.ps1" ]]; then
        expected_ps="${hash}"
        ((ps_count += 1))
      fi
    fi
  done <"${DOWNLOAD_DIR}/SHA256SUMS"
  if ((tar_count != 1)); then
    prebuilt_error "${sums_url} must list exactly one aiand-cli-<version>.tgz; it lists ${tar_count}"
    stop_prebuilt_install
  fi
  if [[ ! "${version}" =~ ${version_re} ]]; then
    prebuilt_error "${sums_url} names an invalid version ${version}"
    stop_prebuilt_install
  fi
  if [[ -n "${pinned}" && "${version}" != "${pinned}" ]]; then
    prebuilt_error "${sums_url} lists aiand-cli-${version}.tgz, not ${pinned}"
    stop_prebuilt_install
  fi
  comparison="$(prebuilt_compare_versions "${version}" "0.8.0")"
  if ((comparison < 0)); then
    prebuilt_error "${sums_url} names @aiand/cli ${version}, older than 0.8.0, the first release published with a SHA256SUMS. Releases before it cannot be verified, so the installer refuses them; install @aiand/cli 0.8.0 or newer."
    stop_prebuilt_install
  fi
  if [[ -z "${pinned}" ]]; then
    installed="$(installed_version)"
    if [[ "${installed}" =~ ${version_re} ]]; then
      comparison="$(prebuilt_compare_versions "${version}" "${installed}")"
      if ((comparison < 0)); then
        prebuilt_error "the latest release is ${version}, older than the installed ${installed}. Refusing to downgrade; set AIAND_VERSION=${version} to install it on purpose."
        stop_prebuilt_install
      fi
    fi
  fi
  if [[ -n "${FROM_DIR}" ]] && ((asset_count == 0)); then
    prebuilt_error "the offline bundle at ${FROM_DIR} has no ${asset}, the prebuilt this machine needs without Node ${MIN_NODE_VERSION}. Use the bundle for this platform, or install Node ${MIN_NODE_VERSION} or newer and run this again."
    stop_prebuilt_install
  fi
  if ((asset_count != 1 || sh_count != 1 || ps_count != 1)); then
    prebuilt_error "${sums_url} must contain exactly one SHA-256 line each for ${asset}, install.sh, and install.ps1"
    stop_prebuilt_install
  fi

  local base_url="${releases}/download/v${version}" sums_name="the v${version} release's SHA256SUMS"
  [[ -n "${FROM_DIR}" ]] && { base_url="${FROM_DIR}"; sums_name="the offline bundle's SHA256SUMS"; }
  local asset_url="${base_url}/${asset}"
  if ! status="$(get_prebuilt_file "${asset}" "${DOWNLOAD_DIR}/${asset}" "${MAX_PREBUILT_ASSET_BYTES}" "${asset_url}")"; then
    stop_prebuilt_install
  fi
  if [[ "${status}" == "404" && -n "${FROM_DIR}" ]]; then
    prebuilt_error "the offline bundle at ${FROM_DIR} lists ${asset} in its SHA256SUMS but does not hold it"
    stop_prebuilt_install
  fi
  if [[ "${status}" != "200" ]]; then
    prebuilt_error "${asset_url} returned HTTP ${status}"
    stop_prebuilt_install
  fi
  if ! actual="$(prebuilt_sha256 "${DOWNLOAD_DIR}/${asset}")" || [[ "${actual}" != "${expected_asset}" ]]; then
    prebuilt_error "integrity check failed: the prebuilt ${asset} does not match the sha256 in ${sums_name}"
    stop_prebuilt_install
  fi

  native_name='aiand'
  [[ "${asset}" == *.exe ]] && native_name='aiand.exe'
  mv -- "${DOWNLOAD_DIR}/${asset}" "${STAGING_DIR}/${native_name}"
  chmod +x "${STAGING_DIR}/${native_name}"
  for script in install.sh install.ps1; do
    if [[ "${script}" == "install.sh" ]]; then expected="${expected_sh}"; else expected="${expected_ps}"; fi
    if ! status="$(get_prebuilt_file "${script}" "${DOWNLOAD_DIR}/${script}" "${MAX_PREBUILT_METADATA_BYTES}" "${base_url}/${script}")"; then
      stop_prebuilt_install
    fi
    if [[ "${status}" != "200" ]]; then
      prebuilt_error "${base_url}/${script} returned HTTP ${status}"
      stop_prebuilt_install
    fi
    if ! actual="$(prebuilt_sha256 "${DOWNLOAD_DIR}/${script}")" || [[ "${actual}" != "${expected}" ]]; then
      prebuilt_error "integrity check failed: ${script} does not match the sha256 in ${sums_name}"
      stop_prebuilt_install
    fi
    mv -- "${DOWNLOAD_DIR}/${script}" "${STAGING_DIR}/${script}"
  done
  printf '{"name":"@aiand/cli","version":"%s"}\n' "${version}" >"${STAGING_DIR}/package.json"
  RELEASE_VERSION="${version}"
  if [[ -n "${FROM_DIR}" ]]; then
    log "Verified prebuilt @aiand/cli ${RELEASE_VERSION} against the offline bundle's SHA256SUMS"
  else
    log "Verified prebuilt @aiand/cli ${RELEASE_VERSION} against the release's SHA256SUMS"
  fi
  mark_installer_owned "${STAGING_DIR}"
}

verify_prebuilt_cli() {
  local source_dir="$1" expected_version="$2" native actual
  native="${source_dir}/aiand"
  case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) native="${source_dir}/aiand.exe" ;; esac
  if [[ ! -f "${native}" ]]; then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
  actual="$("${native}" --version 2>/dev/null)" || actual=''
  if [[ "${actual}" != "${expected_version}" ]]; then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
  if ! "${native}" --help >/dev/null 2>&1; then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
}

# Stage 5, clone path: swap the staged checkout in for INSTALL_DIR. Runs only
# after the staged build verified; on any failure the previous install is
# restored. Clears STAGING_DIR on success so the EXIT trap is a no-op.
activate_staged_install() {
  local staging_dir="$1" previous
  if [[ -e "${INSTALL_DIR}" ]]; then
    previous="${INSTALL_DIR}.prev-$$"
    if [[ -e "${previous}" || -L "${previous}" ]]; then
      previous="${previous}-$(date +%s)-${RANDOM:-0}"
    fi
    SWAP_PREVIOUS="${previous}"
    if ! mv "${INSTALL_DIR}" "${previous}"; then
      SWAP_PREVIOUS=""
      echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
      exit 1
    fi
    if ! mv "${staging_dir}" "${INSTALL_DIR}"; then
      if ! mv "${previous}" "${INSTALL_DIR}"; then
        echo "error: staged swap failed; previous install is at ${previous}" >&2
        exit 1
      fi
      SWAP_PREVIOUS=""
      echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
      exit 1
    fi
    SWAP_PREVIOUS=""
    rm -rf -- "${previous}"
  else
    if ! mv "${staging_dir}" "${INSTALL_DIR}"; then
      echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
      exit 1
    fi
  fi
  STAGING_DIR=""
}

# The pid a run put in the name of a folder it made ($1 is the name, $2 what
# precedes the pid), or nothing for a name from before they carried one. The
# pid is the digits that follow, alone (`cli.prev-1234`) or before a `-` and
# more (`.cli-staging-1234-abcdef`, `cli.prev-1234-1700000000-42`).
leftover_pid() {
  local rest="${1#"$2"}"
  if [[ "${rest}" =~ ^([0-9]+)(-.*)?$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  fi
  return 0
}

# True when the installer that made folder $1 (the pid in its name; $2 is what
# precedes it) is still running.
leftover_in_use() {
  local pid
  pid="$(leftover_pid "${1##*/}" "$2")"
  [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null
}

# A run that was killed (SIGKILL, power loss) between the two moves of the swap
# leaves the previous install beside a missing INSTALL_DIR, and the trap never
# ran. Put it back before anything else happens, so `aiand` works again even if
# this run goes on to fail.
recover_interrupted_swap() {
  [[ -e "${INSTALL_DIR}" || -L "${INSTALL_DIR}" ]] && return 0
  local candidate newest="" pid
  for candidate in "${INSTALL_DIR}".prev-*; do
    [[ -d "${candidate}" ]] || continue
    # A symlinked INSTALL_DIR moves aside as a symlinked .prev-<pid>. Only
    # restore a symlink when its name carries a swap pid, so a manual link is
    # left alone.
    if [[ -L "${candidate}" ]]; then
      pid="$(leftover_pid "${candidate##*/}" "${INSTALL_DIR##*/}.prev-")"
      [[ -n "${pid}" ]] || continue
    fi
    is_aiand_cli_package "${candidate}/package.json" || continue
    # Another installer is between the two moves of its swap: this is its
    # install, and putting it back would make its second move nest the new one
    # inside it.
    leftover_in_use "${candidate}" "${INSTALL_DIR##*/}.prev-" && continue
    if [[ -z "${newest}" || "${candidate}" -nt "${newest}" ]]; then
      newest="${candidate}"
    fi
  done
  [[ -n "${newest}" ]] || return 0
  if mv -- "${newest}" "${INSTALL_DIR}"; then
    log "Put back the previous installation from ${newest}, which an interrupted update had set aside"
  else
    echo "error: could not put back the previous installation from ${newest}" >&2
    exit 1
  fi
}

# Remove what an earlier run left next to INSTALL_DIR: staging folders, and the
# previous install of a swap that did finish (INSTALL_DIR is back by now).
# Only real folders that are the installer's own are touched: a staging folder
# holds nothing that is not an @aiand/cli package, a previous install is one.
# A folder a still-running installer is using (its pid is in the name) is left.
remove_install_leftovers() {
  local candidate name pid
  local base="${INSTALL_DIR##*/}"
  if [[ -e "${INSTALL_DIR}" ]]; then
    for candidate in "${INSTALL_DIR}".prev-*; do
      [[ -d "${candidate}" && ! -L "${candidate}" ]] || continue
      is_aiand_cli_package "${candidate}/package.json" || continue
      pid="$(leftover_pid "${candidate##*/}" "${base}.prev-")"
      remove_leftover "${candidate}" "${pid}"
    done
  fi
  for candidate in "$(dirname "${INSTALL_DIR}")"/.cli-staging-*; do
    [[ -d "${candidate}" && ! -L "${candidate}" ]] || continue
    if [[ -f "${candidate}/package.json" ]] && ! is_aiand_cli_package "${candidate}/package.json"; then
      continue
    fi
    name="${candidate##*/}"
    pid="$(leftover_pid "${name}" ".cli-staging-")"
    remove_leftover "${candidate}" "${pid}"
  done
}

# Remove folder $1 unless the process $2 (when there is one) is still running.
remove_leftover() {
  if [[ -n "${2}" ]] && kill -0 "${2}" 2>/dev/null; then
    return 0
  fi
  if rm -rf -- "${1}"; then
    log "Removed ${1}, left behind by an interrupted install"
  fi
}

# Run the built CLI's entry point the way the launcher will, before any
# launcher is written: the reported version must equal the staged
# package.json version (and the release's, when $2 names one) and --help
# must exit 0.
verify_built_cli() {
  local source_dir="$1" want="${2:-}" node_bin expected actual
  node_bin="$(command -v node)"
  expected="$(package_json_version "${source_dir}/package.json")"
  if [[ -z "${expected}" || ( -n "${want}" && "${expected}" != "${want}" ) ]]; then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
  actual="$("${node_bin}" --disable-warning=ExperimentalWarning "${source_dir}/dist/index.js" --version 2>/dev/null || true)"
  if [[ "${actual}" != "${expected}" ]]; then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
  if ! "${node_bin}" --disable-warning=ExperimentalWarning "${source_dir}/dist/index.js" --help >/dev/null 2>&1; then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
}

ensure_build() {
  local source_dir="$1"
  if [[ "${AIAND_SKIP_BUILD:-}" == "1" && -f "${source_dir}/dist/index.js" ]]; then
    return
  fi
  log "Building aiand..."
  local npm_loglevel=error
  if [[ "${AIAND_INSTALL_VERBOSE:-}" == "1" ]]; then
    npm_loglevel=notice
  fi
  # --omit=dev would drop the TypeScript compiler the build needs; the CLI
  # itself ships zero runtime dependencies, so node_modules never runs.
  # --prefer-offline reuses the npm cache on a re-run and still hits the
  # network when a package is missing.
  if ! (cd "${source_dir}" && npm ci --ignore-scripts --no-fund --no-audit --prefer-offline --loglevel="${npm_loglevel}"); then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
  if ! (cd "${source_dir}" && npm run build --loglevel="${npm_loglevel}" >/dev/null); then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
  if [[ ! -f "${source_dir}/dist/index.js" ]]; then
    echo "error: staged aiand verification failed; the existing installation was left unchanged." >&2
    exit 1
  fi
}

add_bin_dir_to_path() {
  local bin_dir="${HOME}/.local/bin"
  local path_entry="export PATH=\"${bin_dir}:\$PATH\""
  local shell_config=""

  export PATH="${bin_dir}:${PATH}"

  if [[ -n "${AIAND_NO_MODIFY_PATH:-}" ]]; then
    log "Skipping persistent PATH update (AIAND_NO_MODIFY_PATH is set)"
    return
  fi

  # Branch on the user's login shell ($SHELL), not the shell running this
  # script (always bash), or fish/nushell users get a ~/.bashrc edit their
  # shell never reads plus a note that cannot work.
  case "${SHELL:-}" in
    *fish*)
      install_note "fish detected: run 'fish_add_path ${bin_dir}' so aiand stays on PATH."
      return
      ;;
    *nushell*|*/nu|nu)
      install_note "nushell detected: append '${bin_dir}' to \$env.PATH in your config.nu (open it with 'config nu') so aiand stays on PATH."
      return
      ;;
  esac

  case "${SHELL:-}" in
    *zsh) shell_config="${HOME}/.zshrc" ;;
    *bash | "")
      # An unset SHELL defaults to bash, the shell running this script.
      if [[ "$(uname -s)" == "Darwin" ]]; then
        shell_config="${HOME}/.bash_profile"
      else
        shell_config="${HOME}/.bashrc"
      fi
      ;;
    *)
      install_note "Add ${bin_dir} to PATH in your shell's startup file so aiand stays on PATH."
      return
      ;;
  esac

  if [[ -n "${shell_config}" ]]; then
    touch "${shell_config}"
    if ! grep -qxF "${path_entry}" "${shell_config}" 2>/dev/null; then
      echo "${path_entry}" >>"${shell_config}"
      install_note "Added ${bin_dir} to PATH in ${shell_config} (open a new terminal if aiand is not found)."
    fi
  fi
}

install_cli_launcher() {
  local source_dir="$1"
  local bin_dir="${HOME}/.local/bin"
  local launcher_path="${bin_dir}/aiand"
  local shadow=""
  local node_bin='' native_name='aiand' line
  local node_prefix='NODE_BIN="${AIAND_NODE_BIN:-' node_suffix='}"'

  refuse_foreign_launcher "${launcher_path}"
  # Snapshot before add_bin_dir_to_path prepends bin_dir: another aiand
  # earlier on PATH keeps shadowing the new launcher in this shell.
  shadow="$(command -v aiand 2>/dev/null || true)"

  mkdir -p "${bin_dir}"
  # Resolve the parent, not the final entry: activation replaces a symlink at
  # INSTALL_DIR, so the launcher must follow its replacement, not its old target.
  source_dir="$(cd "$(dirname "${source_dir}")" && pwd -P)/$(basename "${source_dir}")"
  case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) native_name='aiand.exe' ;; esac
  local safe_node_re='^/[A-Za-z0-9/_.:@+, ~()-]+$'
  if node_meets_minimum; then
    node_bin="$(command -v node 2>/dev/null || true)"
  elif [[ -f "${launcher_path}" ]]; then
    # A switch to prebuilt may hide Node from PATH. Retain the old launcher's
    # literal baked path so restoring the npm install still works. Never eval it.
    while IFS= read -r line || [[ -n "${line}" ]]; do
      if [[ "${line}" == "${node_prefix}"*"${node_suffix}" ]]; then
        node_bin="${line#"${node_prefix}"}"
        node_bin="${node_bin%"${node_suffix}"}"
        break
      fi
    done <"${launcher_path}"
  fi
  # Require an absolute executable file path whose characters stay literal
  # inside double-quoted parameter expansion in the generated launcher.
  if [[ ! "${node_bin}" =~ ${safe_node_re} || ! -f "${node_bin}" || ! -x "${node_bin}" ]]; then
    node_bin=''
  fi
  # Publish one complete launcher before the directory swap. It works with
  # either layout, including the previous installation restored by cleanup.
  LAUNCHER_TEMP="$(mktemp "${bin_dir}/.aiand-launcher-$$-XXXXXX")"
  cat >"${LAUNCHER_TEMP}" <<EOF
#!/usr/bin/env bash
# ${LAUNCHER_HEADER}. Selects the installed layout, even after an interrupted update.
if [ ! -f "${source_dir}/dist/index.js" ] && [ -x "${source_dir}/${native_name}" ]; then
  exec "${source_dir}/${native_name}" "\$@"
fi
NODE_BIN="\${AIAND_NODE_BIN:-${node_bin}}"
if ! [ -x "\$NODE_BIN" ]; then
  NODE_BIN="\$(command -v node 2>/dev/null)"
  # A relative hit came from an empty or "." PATH entry: the current directory.
  case "\$NODE_BIN" in /*) ;; *) NODE_BIN="" ;; esac
fi
if [ -z "\$NODE_BIN" ] || ! [ -x "\$NODE_BIN" ]; then
  echo "aiand: Node.js was not found. Install Node ${MIN_NODE_VERSION}+ and re-run the aiand installer." >&2
  exit 1
fi
# --disable-warning keeps node's ExperimentalWarning off aiand's stderr; the
# flag exists since Node 21.3 and this installer requires ${MIN_NODE_MAJOR}+.
exec "\$NODE_BIN" --disable-warning=ExperimentalWarning "${source_dir}/dist/index.js" "\$@"
EOF
  chmod 755 "${LAUNCHER_TEMP}"
  mv -f -- "${LAUNCHER_TEMP}" "${launcher_path}"
  LAUNCHER_TEMP=""

  if [[ -n "${shadow}" && "${shadow}" != "${launcher_path}" ]]; then
    install_note "Another aiand at ${shadow} shadows the new launcher in this shell (open a new terminal if aiand is not found)."
  fi
}
# Run the freshly written launcher, not dist/ directly: this is the command
# the user will type, so it proves the launcher itself works.
show_installed_version() {
  local launcher="$1" version
  if ! version="$("${launcher}" --version 2>/dev/null)" || [[ -z "${version}" ]]; then
    echo "error: ${launcher} --version failed after install." >&2
    exit 1
  fi
  log "Installed aiand ${version} (${launcher})"
}

# True iff a person is at a terminal we can both write to and read from. Under
# `curl | bash` stdin is the script, so answers come from /dev/tty; opening it
# (not just -r) fails when there is no controlling terminal (CI, sandboxes).
can_prompt() {
  [[ -t 1 && -t 2 && -z "${CI:-}" ]] || return 1
  { : </dev/tty; } 2>/dev/null
}

# Offer the next step instead of printing it. Never fails the install: the CLI
# is already in place, and `aiand login` can always be run later.
offer_login() {
  local launcher="$1" answer
  # `aiand login` stores nothing while the environment key is the session.
  if [[ -n "${AIAND_API_KEY:-}" ]]; then
    log "Done. Using the key in AIAND_API_KEY."
    return
  fi
  if ! can_prompt; then
    log "Done. Run 'aiand login' to sign in."
    return
  fi
  # --local reads the stored session without a network call.
  if "${launcher}" whoami --local >/dev/null 2>&1 </dev/null; then
    log "Done. You are already signed in."
    return
  fi
  # Ctrl+C here cancels the question or the login, not the finished install.
  # A no-op trap (not '') leaves children at the default SIGINT, so login
  # still stops. bash 3.2 restarts `read` after a trap, so the question runs
  # in a subshell, which resets the trap and dies on Ctrl+C.
  trap ':' INT
  if ! answer="$(read -r -p "Log in to ai& now? [Y/n] " reply </dev/tty && printf '%s' "${reply}")"; then
    answer="n"
    printf '\n' >&2
  fi
  if [[ -n "${answer}" && ! "${answer}" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    log "Done. Run 'aiand login' when you are ready."
  elif "${launcher}" login </dev/tty; then
    log "Done."
  else
    log "Login did not finish. Run 'aiand login' to try again."
  fi
  trap 'exit 130' INT
}

# Resolve a user-controlled path for rm -rf: canonical when it (or its
# parent) exists, else as spelled. Prints the result.
canonical_target() {
  local orig="$1" parent
  if ! (cd "${orig}" 2>/dev/null && pwd -P); then
    if parent="$(cd "$(dirname "${orig}")" 2>/dev/null && pwd -P)"; then
      printf '%s\n' "${parent}/$(basename "${orig}")"
    else
      printf '%s\n' "${orig}"
    fi
  fi
}

# Run the installed launcher (the Git Bash shim, or aiand.cmd via cmd.exe).
run_launcher() {
  local launcher="$1"
  shift
  if [[ "${launcher}" == *.cmd ]] && command -v cmd.exe >/dev/null 2>&1; then
    cmd.exe //c "${launcher}" "$@"
  else
    "${launcher}" "$@"
  fi
}

# The purge helpers below run on any Node that can run this probe, which uses
# what they use: a bare `require("fs")` (the `node:` prefix needs 14.18 or
# 16), JSON.parse and an optional catch binding. Older ones fall back to awk.
has_purge_node() {
  command -v node >/dev/null 2>&1 &&
    node -e 'const fs = require("fs"); try { JSON.parse("{}"); } catch { process.exit(1); } process.exit(typeof fs.readFileSync === "function" ? 0 : 1);' >/dev/null 2>&1
}

# Strict RFC 8259 JSON parser in POSIX awk for Node-less prebuilt installs,
# matching the fail-closed contract of the node parsers below.
# Modes:
#   unrevoked        -> stdin is logout JSON; prints unrevoked profiles, exit 2 on invalid
#   credential_names -> stdin is credentials.json; prints top-level keys, exit 2 on invalid
#   leftovers        -> stdin is logout --all JSON; prints kind<TAB>value, exit 0 on invalid
purge_json_awk() {
  LC_ALL=C awk -v mode="$1" '
    BEGIN {
      for (i = 1; i < 256; i++) ord[sprintf("%c", i)] = i
      hex = "0123456789abcdef"
      next_id = 0
    }
    { src = (NR == 1 ? $0 : src "\n" $0) }
    function fail() {
      exit (mode == "leftovers" ? 0 : 2)
    }
    function sanitize(s,   out, i, n, c, b, b2) {
      out = ""
      n = length(s)
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        b = ord[c] + 0
        if (b < 32 || b == 127) {
          out = out "?"
        } else if (b == 194 && i < n) {
          b2 = ord[substr(s, i + 1, 1)] + 0
          if (b2 >= 128 && b2 <= 159) {
            out = out "?"
            i++
          } else {
            out = out c
          }
        } else {
          out = out c
        }
      }
      return out
    }
    function skip_ws(   c) {
      while (pos <= len) {
        c = substr(src, pos, 1)
        if (c == " " || c == "\t" || c == "\r" || c == "\n") pos++
        else break
      }
    }
    function hex4(at,   i, d, v) {
      if (at + 3 > len) fail()
      v = 0
      for (i = 0; i < 4; i++) {
        d = index(hex, tolower(substr(src, at + i, 1)))
        if (d == 0) fail()
        v = v * 16 + (d - 1)
      }
      return v
    }
    function utf8_cp(cp) {
      if (cp == 0) return "\001"
      if (cp < 128) return sprintf("%c", cp)
      if (cp < 2048) return sprintf("%c%c", 192 + int(cp / 64), 128 + (cp % 64))
      if (cp < 65536) {
        return sprintf("%c%c%c", 224 + int(cp / 4096), 128 + int((cp % 4096) / 64), 128 + (cp % 64))
      }
      return sprintf("%c%c%c%c", 240 + int(cp / 262144), 128 + int((cp % 262144) / 4096), 128 + int((cp % 4096) / 64), 128 + (cp % 64))
    }
    function parse_string(   out, c, b, cp, lo) {
      if (substr(src, pos, 1) != "\"") fail()
      pos++
      out = ""
      while (pos <= len) {
        c = substr(src, pos, 1)
        if (c == "\"") {
          pos++
          return out
        }
        if (c == "\\") {
          pos++
          if (pos > len) fail()
          c = substr(src, pos, 1)
          pos++
          if (c == "\"" || c == "\\" || c == "/") out = out c
          else if (c == "b") out = out "\b"
          else if (c == "f") out = out "\f"
          else if (c == "n") out = out "\n"
          else if (c == "r") out = out "\r"
          else if (c == "t") out = out "\t"
          else if (c == "u") {
            cp = hex4(pos)
            pos += 4
            if (cp >= 55296 && cp <= 56319 && pos + 5 <= len && substr(src, pos, 2) == "\\u") {
              lo = hex4(pos + 2)
              if (lo >= 56320 && lo <= 57343) {
                pos += 6
                cp = 65536 + (cp - 55296) * 1024 + (lo - 56320)
              }
            }
            out = out utf8_cp(cp)
          } else {
            fail()
          }
        } else {
          b = ord[c] + 0
          if (b < 32) fail()
          out = out c
          pos++
        }
      }
      fail()
    }
    function check_delim(   c) {
      if (pos > len) return
      c = substr(src, pos, 1)
      if (c != " " && c != "\t" && c != "\r" && c != "\n" && c != "," && c != "]" && c != "}") fail()
    }
    function parse_value(depth,   id, c, k, v, rest) {
      if (depth > 64) fail()
      skip_ws()
      if (pos > len) fail()
      c = substr(src, pos, 1)
      id = ++next_id
      if (c == "{") {
        type[id] = "obj"
        nkeys[id] = 0
        pos++
        skip_ws()
        if (pos <= len && substr(src, pos, 1) == "}") {
          pos++
          return id
        }
        while (1) {
          skip_ws()
          if (pos > len || substr(src, pos, 1) != "\"") fail()
          k = parse_string()
          skip_ws()
          if (pos > len || substr(src, pos, 1) != ":") fail()
          pos++
          v = parse_value(depth + 1)
          if (!((id SUBSEP k) in obj_has)) {
            obj_has[id, k] = 1
            nkeys[id]++
            keys[id, nkeys[id]] = k
          }
          obj[id, k] = v
          skip_ws()
          if (pos > len) fail()
          c = substr(src, pos, 1)
          if (c == "}") {
            pos++
            return id
          }
          if (c != ",") fail()
          pos++
        }
      }
      if (c == "[") {
        type[id] = "arr"
        nitems[id] = 0
        pos++
        skip_ws()
        if (pos <= len && substr(src, pos, 1) == "]") {
          pos++
          return id
        }
        while (1) {
          v = parse_value(depth + 1)
          nitems[id]++
          items[id, nitems[id]] = v
          skip_ws()
          if (pos > len) fail()
          c = substr(src, pos, 1)
          if (c == "]") {
            pos++
            return id
          }
          if (c != ",") fail()
          pos++
        }
      }
      if (c == "\"") {
        type[id] = "str"
        val[id] = parse_string()
        return id
      }
      if (substr(src, pos, 4) == "true") {
        type[id] = "bool"
        val[id] = "true"
        pos += 4
        check_delim()
        return id
      }
      if (substr(src, pos, 5) == "false") {
        type[id] = "bool"
        val[id] = "false"
        pos += 5
        check_delim()
        return id
      }
      if (substr(src, pos, 4) == "null") {
        type[id] = "null"
        val[id] = "null"
        pos += 4
        check_delim()
        return id
      }
      rest = substr(src, pos)
      if (match(rest, /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/) && RSTART == 1) {
        type[id] = "num"
        val[id] = substr(rest, 1, RLENGTH)
        pos += RLENGTH
        check_delim()
        return id
      }
      fail()
    }
    function node_str(id) {
      if (type[id] == "str" || type[id] == "num" || type[id] == "bool" || type[id] == "null") {
        return val[id]
      }
      return ""
    }
    function emit_array(arr_id, prefix,   i) {
      if (arr_id == "" || type[arr_id] != "arr") return
      for (i = 1; i <= nitems[arr_id]; i++) {
        print prefix "\t" sanitize(node_str(items[arr_id, i]))
      }
    }
    END {
      len = length(src)
      pos = 1
      root = parse_value(0)
      skip_ws()
      if (pos <= len) fail()
      if (type[root] != "obj") fail()
      if (mode == "credential_names") {
        for (i = 1; i <= nkeys[root]; i++) print sanitize(keys[root, i])
        exit 0
      }
      if (mode == "leftovers") {
        if ((root SUBSEP "keys_left_on_disk") in obj_has) {
          emit_array(obj[root, "keys_left_on_disk"], "key")
        }
        if ((root SUBSEP "config_dir") in obj_has && type[obj[root, "config_dir"]] == "obj") {
          dir_id = obj[root, "config_dir"]
          if ((dir_id SUBSEP "kept") in obj_has) emit_array(obj[dir_id, "kept"], "kept")
          if ((dir_id SUBSEP "left") in obj_has) emit_array(obj[dir_id, "left"], "left")
        }
        if ((root SUBSEP "problems") in obj_has) {
          emit_array(obj[root, "problems"], "problem")
        }
        if ((root SUBSEP "overlays") in obj_has && type[obj[root, "overlays"]] == "obj") {
          ov_id = obj[root, "overlays"]
          if ((ov_id SUBSEP "unmarked_with_key") in obj_has) emit_array(obj[ov_id, "unmarked_with_key"], "problem")
        }
        exit 0
      }
      if (mode == "unrevoked") {
        all = ((root SUBSEP "profiles") in obj_has && type[obj[root, "profiles"]] == "arr")
        if ((root SUBSEP "complete") in obj_has && type[obj[root, "complete"]] == "bool" && val[obj[root, "complete"]] == "false" && (root SUBSEP "problems") in obj_has && type[obj[root, "problems"]] == "arr" && nitems[obj[root, "problems"]] > 0) {
          print "(credentials logout --all could not read)"
        }
        if (all && nitems[obj[root, "profiles"]] == 0) {
          nlisted = split(ENVIRON["AIAND_PURGE_NAMES"], listed_arr, "\n")
          for (i = 1; i <= nlisted; i++) {
            if (listed_arr[i] != "") print sanitize(listed_arr[i])
          }
        }
        row_count = all ? nitems[obj[root, "profiles"]] : 1
        for (i = 1; i <= row_count; i++) {
          row = all ? items[obj[root, "profiles"], i] : root
          if (type[row] != "obj") fail()
          if (((row SUBSEP "signed_in") in obj_has && type[obj[row, "signed_in"]] == "bool" && val[obj[row, "signed_in"]] == "false") || ((row SUBSEP "source") in obj_has && type[obj[row, "source"]] == "str" && val[obj[row, "source"]] == "pasted-key") || ((row SUBSEP "revoked") in obj_has && type[obj[row, "revoked"]] == "bool" && val[obj[row, "revoked"]] == "true")) {
            continue
          }
          if ((row SUBSEP "profile") in obj_has && type[obj[row, "profile"]] == "str") {
            print sanitize(val[obj[row, "profile"]])
          } else {
            print "?"
          }
        }
        exit 0
      }
      fail()
    }
  ' 2>/dev/null
}

# Reads one `aiand logout --json` result (one profile) or `logout --all
# --json` result (a `profiles` array) on stdin and prints each profile whose
# minted key is not confirmed revoked. Pasted keys are not ours to revoke,
# and a profile that was not signed in has nothing to revoke. Anything it
# cannot read counts as unconfirmed, so the caller fails closed: exit 2 for
# text that is not a result; a `complete: false` carrying `problems` (the CLI
# could not read credentials, so its rows are not the whole story); and an
# empty `profiles` list while AIAND_PURGE_NAMES (the profile names
# credentials.json listed before sign-out, one per line) names some, which are
# then printed as unrevoked.
unrevoked_profiles() {
  if ! has_purge_node; then
    purge_json_awk unrevoked
    return $?
  fi
  node -e '
    let text = "";
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      let doc;
      try { doc = JSON.parse(text); } catch { process.exit(2); }
      if (doc === null || typeof doc !== "object") process.exit(2);
      const show = (name) => String(name).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
      const all = Array.isArray(doc.profiles);
      const rows = all ? doc.profiles : [doc];
      if (doc.complete === false && Array.isArray(doc.problems) && doc.problems.length > 0) {
        console.log("(credentials logout --all could not read)");
      }
      const listed = (process.env.AIAND_PURGE_NAMES || "").split("\n").filter(Boolean);
      if (all && rows.length === 0) for (const name of listed) console.log(show(name));
      for (const row of rows) {
        if (row === null || typeof row !== "object") process.exit(2);
        if (row.signed_in === false || row.source === "pasted-key" || row.revoked === true) continue;
        console.log(typeof row.profile === "string" ? show(row.profile) : "?");
      }
    });
  ' 2>/dev/null
}

# Prints the profile names credentials.json (in $1) lists, one per line: none
# when the file is absent, exit 2 when it exists but cannot be read, which the
# caller treats as "cannot prove nothing is signed in".
purge_credential_names() {
  if ! has_purge_node; then
    if [[ ! -e "$1" ]]; then
      [[ -L "$1" ]] && return 2
      return 0
    fi
    [[ -f "$1" && -r "$1" ]] || return 2
    purge_json_awk credential_names <"$1"
    return $?
  fi
  node -e '
    const fs = require("fs");
    let text;
    try { text = fs.readFileSync(process.argv[1], "utf8"); } catch (e) { process.exit(e.code === "ENOENT" ? 0 : 2); }
    let doc;
    try { doc = JSON.parse(text); } catch { process.exit(2); }
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) process.exit(2);
    for (const name of Object.keys(doc)) console.log(name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?"));
  ' "$1" 2>/dev/null
}

# Reads a `logout --all --json` result on stdin and prints what it says it left
# on this machine, one `kind<TAB>value` line each: `key` (a file still holding
# an ai& key), `kept` and `left` (what it kept or did not recognise in the
# config directory), `problem`. Control characters are replaced, since the
# strings can carry text from files and errors.
logout_leftovers() {
  if ! has_purge_node; then
    purge_json_awk leftovers
    return $?
  fi
  node -e '
    let text = "";
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      let doc;
      try { doc = JSON.parse(text); } catch { process.exit(0); }
      if (doc === null || typeof doc !== "object") process.exit(0);
      const show = (value) => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
      const list = (value) => (Array.isArray(value) ? value : []);
      for (const file of list(doc.keys_left_on_disk)) console.log("key\t" + show(file));
      const dir = doc.config_dir && typeof doc.config_dir === "object" ? doc.config_dir : {};
      for (const name of list(dir.kept)) console.log("kept\t" + show(name));
      for (const name of list(dir.left)) console.log("left\t" + show(name));
      for (const problem of list(doc.problems)) console.log("problem\t" + show(problem));
      const overlays = doc.overlays && typeof doc.overlays === "object" ? doc.overlays : {};
      for (const dir of list(overlays.unmarked_with_key)) console.log("problem\t" + show(dir));
    });
  ' 2>/dev/null
}

# What `logout --all` left, from `logout_leftovers` lines in $1, printed where
# it cannot be missed. Nothing when it left nothing.
print_purge_leftovers() {
  local lines="$1" kind value
  [[ -n "${lines}" ]] || return 0
  {
    echo ""
    echo "!! aiand logout --all did not finish cleaning up. What it left:"
    while IFS=$'\t' read -r kind value; do
      case "${kind}" in
        key) echo "!!   An ai& key is still in ${value}. Open that file and delete the key by hand." ;;
        kept) echo "!!   Kept ${value} in the config directory: it still wires ai& into an agent, or is the sign-in a failed revoke needs." ;;
        left) echo "!!   ${value} in the config directory is not aiand's, so it was left." ;;
        problem) echo "!!   ${value}" ;;
      esac
    done <<<"${lines}"
    echo ""
  } >&2
}

# --purge: sign every profile out through the installed CLI, with stdin closed
# so it revokes without asking. A CLI that exits 0 after a failed revoke (older
# ones) would let the purge delete the only credential that can revoke the key,
# so the verdict comes from the JSON each CLI emits, not the exit code: every
# minted key must report revoked, or the purge deletes nothing. `logout --all`
# also strips every agent and deletes snapshots, overlays and the config
# directory (keeping a profile whose revoke failed), and refuses to run
# unconfirmed off a terminal, so it gets --force: --purge is the confirmation.
# It exits non-zero when it left something behind (a kept snapshot, a key still
# in an agent's file): PURGE_ALL_EXIT carries that and PURGE_LEFTOVERS what it
# reported, so the caller deletes no further than it kept. An older CLI gets
# `logout --profile` per profile and the caller deletes the directory.
PURGE_ALL_EXIT=0
PURGE_LEFTOVERS=""
purge_sign_out() {
  local launcher="$1" config_dir="$2" help profiles line name result unrevoked listed status failed=0 bad=() seen=" "
  if ! has_purge_node && ! command -v awk >/dev/null 2>&1; then
    echo "Error: node or awk is needed to confirm that signing out revoked the keys." >&2
    return 1
  fi
  # Read before signing out: logout --all deletes the file, and a CLI that
  # could not read it reports no profiles at all, which must not pass for
  # "nothing was signed in".
  if ! listed="$(purge_credential_names "${config_dir}/credentials.json")"; then
    echo "Error: could not read ${config_dir}/credentials.json, so the installer cannot tell which keys need revoking." >&2
    return 1
  fi
  help="$(run_launcher "${launcher}" logout --help 2>/dev/null </dev/null || true)"
  if [[ "${help}" == *"--all"* ]]; then
    log "Signing out of every profile (aiand logout --all)..."
    status=0
    result="$(run_launcher "${launcher}" logout --all --force --json </dev/null)" || status=$?
    PURGE_ALL_EXIT="${status}"
    PURGE_LEFTOVERS="$(logout_leftovers <<<"${result}" || true)"
    if ! unrevoked="$(AIAND_PURGE_NAMES="${listed}" unrevoked_profiles <<<"${result}")"; then
      echo "Error: could not read the result of aiand logout --all." >&2
      print_purge_leftovers "${PURGE_LEFTOVERS}"
      return 1
    fi
    if [[ -n "${unrevoked}" ]]; then
      echo "Error: could not revoke the keys of: ${unrevoked//$'\n'/, }." >&2
      print_purge_leftovers "${PURGE_LEFTOVERS}"
      return 1
    fi
    if ((status != 0)); then
      echo "Note: aiand logout --all exited ${status} after revoking every key; what it left behind is listed at the end, and the config directory is kept." >&2
    fi
    return 0
  fi
  if ! profiles="$(run_launcher "${launcher}" config profiles --json 2>/dev/null </dev/null)"; then
    echo "Error: could not list profiles to sign out of." >&2
    return 1
  fi
  log "Signing out of every profile (aiand logout --profile …)..."
  while IFS= read -r line; do
    if [[ "${line}" =~ \"name\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]]; then
      name="${BASH_REMATCH[1]}"
      seen+="${name} "
      status=0
      result="$(run_launcher "${launcher}" logout --profile "${name}" --json </dev/null)" || status=$?
      if ((status != 0)) || ! unrevoked="$(unrevoked_profiles <<<"${result}")" || [[ -n "${unrevoked}" ]]; then
        bad+=("${name}")
        failed=1
      fi
    fi
  done <<<"${profiles}"
  # A sign-in credentials.json lists but the profile list did not is one this
  # loop never revoked.
  while IFS= read -r name; do
    if [[ -n "${name}" && "${seen}" != *" ${name} "* ]]; then
      bad+=("${name}")
      failed=1
    fi
  done <<<"${listed}"
  if ((failed)); then
    echo "Error: could not confirm that the key for ${bad[*]} was revoked." >&2
  fi
  return "${failed}"
}

uninstall_cli() {
  # See the header for the contract. --force skips the agent teardown for
  # broken installs where no working launcher remains.
  local force=0 purge=0 purge_incomplete=0 arg
  for arg in "$@"; do
    case "${arg}" in
      --force) force=1 ;;
      --purge) purge=1 ;;
      *)
        usage
        exit 1
        ;;
    esac
  done
  if [[ "${AIAND_UNINSTALL_FORCE:-}" == "1" ]]; then
    force=1
  fi

  local home_real launcher launcher_cmd working_launcher checkout checkout_orig checkout_parent off_ok kept_launcher kept_cmd config_dir config_exists
  home_real="$(cd "${HOME}" 2>/dev/null && pwd -P || printf '%s' "${HOME}")"
  launcher="${home_real}/.local/bin/aiand"
  # install.ps1 writes aiand.cmd next to the Git Bash shim; uninstall must
  # remove both and may need the .cmd file for `init --off` when the shim
  # is missing or not executable.
  launcher_cmd="${home_real}/.local/bin/aiand.cmd"
  checkout="${AIAND_DIR:-${home_real}/.aiand/cli}"
  # AIAND_DIR is user-controlled: canonicalize before comparing ("$HOME/",
  # "$HOME//" and "//" name the same directories), then refuse HOME itself,
  # /, and anything outside HOME. Resolve against a saved copy so a failed
  # lookup never canonicalizes "" (i.e. "."). When neither the checkout nor
  # its parent exists there is nothing to delete (local-checkout installs),
  # so the original spelling is kept and uninstall still removes the launcher.
  checkout_orig="${checkout}"
  if ! checkout="$(cd "${checkout_orig}" 2>/dev/null && pwd -P)"; then
    if checkout_parent="$(cd "$(dirname "${checkout_orig}")" 2>/dev/null && pwd -P)"; then
      checkout="${checkout_parent}/$(basename "${checkout_orig}")"
    else
      checkout="${checkout_orig}"
    fi
  fi
  if [[ "${checkout}" == "/" || "${checkout}" == "${home_real}" || "${checkout}" == "${home_real}/" ]]; then
    echo "Error: refusing to remove ${checkout}; unset AIAND_DIR and re-run." >&2
    exit 1
  fi
  if [[ "${checkout}" != "${home_real}"/* ]]; then
    echo "Error: refusing to remove ${checkout}; it is outside ${home_real}." >&2
    exit 1
  fi

  # Same resolution as the CLI's configDir() (src/fsutil.ts). --purge deletes
  # it, so it gets the checkout's guard plus a name check, all before any
  # teardown: a refusal leaves everything in place.
  # A config directory that does not exist has nothing to delete and nothing
  # to canonicalize: guarding its spelling would refuse a HOME reached through
  # a symlink (HOME=/home/u -> /mnt/u) whose ~/.config/aiand was never made.
  config_dir="${AIAND_CONFIG_DIR:-${XDG_CONFIG_HOME:-${HOME}/.config}/aiand}"
  config_exists=0
  [[ -e "${config_dir}" ]] && config_exists=1
  if ((purge && config_exists)); then
    config_dir="$(canonical_target "${config_dir}")"
    if [[ "${config_dir}" == "/" || "${config_dir}" == "${home_real}" || "${config_dir}" == "${home_real}/" || "${config_dir}" != "${home_real}"/* ]]; then
      echo "Error: refusing to purge ${config_dir}; it is not strictly inside ${home_real}. Nothing was deleted." >&2
      exit 1
    fi
    if [[ "$(basename "${config_dir}")" != "aiand" ]]; then
      echo "Error: refusing to purge ${config_dir}; an aiand config directory is named aiand. Nothing was deleted; remove it yourself if you are sure." >&2
      exit 1
    fi
  fi

  # Ownership (is_installer_owned) is checked before any teardown or delete.
  if [[ -e "${checkout}" ]] && ! is_aiand_cli_package "${checkout}/package.json"; then
    echo "Error: ${checkout} is not an aiand checkout; it was left untouched. Remove it manually if you are sure." >&2
    exit 1
  fi
  if [[ -e "${checkout}" ]] && ! is_installer_owned "${checkout}"; then
    echo "Error: ${checkout} is not an installer-owned checkout; it was left untouched. Uninstall the installer's checkout (default ~/.aiand/cli) or remove ${checkout} manually." >&2
    exit 1
  fi

  if ((force == 0)); then
    if [[ -x "${launcher}" ]] && ! is_aiand_launcher "${launcher}"; then
      echo "Error: ${launcher} was not written by the aiand installer; refusing to run it. Move or remove it and re-run, or bypass agent teardown with --force (AIAND_UNINSTALL_FORCE=1). Nothing was deleted." >&2
      exit 1
    fi
    working_launcher=""
    if [[ -x "${launcher}" ]]; then
      working_launcher="${launcher}"
    elif [[ -f "${launcher_cmd}" ]]; then
      if ! is_aiand_launcher "${launcher_cmd}"; then
        echo "Error: ${launcher_cmd} was not written by the aiand installer; refusing to run it. Move or remove it and re-run, or bypass agent teardown with --force (AIAND_UNINSTALL_FORCE=1). Nothing was deleted." >&2
        exit 1
      fi
      working_launcher="${launcher_cmd}"
    fi
    if [[ -n "${working_launcher}" ]]; then
      log "Turning agents off..."
      off_ok=0
      if run_launcher "${working_launcher}" init --off; then
        off_ok=1
      fi
      if ((off_ok == 0)); then
        echo "Error: agent teardown failed; nothing was deleted. Fix the failure and re-run, or bypass it with --force (AIAND_UNINSTALL_FORCE=1)." >&2
        exit 1
      fi
      if ((purge)) && ! purge_sign_out "${working_launcher}" "${config_dir}"; then
        echo "Error: signing out did not revoke every key, so the installer deleted nothing. Fix the failure and re-run (a profile whose revoke failed is kept where the CLI can retry it), or skip sign-out with --force --purge; the keys are then not revoked, so revoke them at https://console.aiand.com/api-keys." >&2
        exit 1
      fi
    else
      echo "Error: no working aiand launcher at ${launcher}; nothing was deleted. Re-run with --force to remove files without turning agents off." >&2
      exit 1
    fi
  fi


  kept_launcher=0
  if [[ -e "${launcher}" ]] && ! is_aiand_launcher "${launcher}"; then
    kept_launcher=1
  else
    rm -f "${launcher}"
  fi
  kept_cmd=0
  if [[ -e "${launcher_cmd}" ]] && ! is_aiand_launcher "${launcher_cmd}"; then
    kept_cmd=1
  else
    rm -f "${launcher_cmd}"
  fi
  if [[ -e "${checkout}" ]]; then
    rm -rf "${checkout}"
  fi
  rmdir "${HOME}/.aiand" 2>/dev/null || true
  if ((kept_launcher || kept_cmd)); then
    echo "Removed ${checkout}."
    if ((kept_launcher)); then
      echo "Kept foreign launcher ${launcher}; remove it manually if you are sure."
    fi
    if ((kept_cmd)); then
      echo "Kept foreign launcher ${launcher_cmd}; remove it manually if you are sure."
    fi
  else
    echo "Removed ${launcher} and ${checkout}."
  fi
  if ((purge)); then
    if ((config_exists)); then
      # A clean logout --all (or none, with --force) leaves the directory to
      # delete. One that exited non-zero kept things on purpose (a snapshot an
      # agent still needs, a sign-in a failed revoke needs), so only what it
      # removed or left empty goes.
      if ((PURGE_ALL_EXIT == 0)); then
        rm -rf -- "${config_dir}"
        echo "Removed profiles, credentials, and agent snapshots under ${config_dir}."
      elif [[ ! -e "${config_dir}" ]]; then
        echo "aiand logout --all already removed ${config_dir}."
      elif rmdir "${config_dir}" 2>/dev/null; then
        echo "Removed the emptied ${config_dir}."
      else
        purge_incomplete=1
        echo "Kept ${config_dir}: aiand logout --all exited ${PURGE_ALL_EXIT} and left what is listed below in it. Nothing in it was deleted past what it removed."
      fi
    else
      echo "There was no config directory at ${config_dir}; nothing to purge there."
    fi
    if ((force)); then
      echo "Note: --force skipped sign-out, so keys this machine minted were not revoked and OS keychain entries may remain. Revoke them in the console."
    fi
    if [[ -n "${AIAND_API_KEY:-}" ]]; then
      echo "Note: AIAND_API_KEY is still set in this shell; unset it."
    fi
    if ((PURGE_ALL_EXIT != 0)); then
      print_purge_leftovers "${PURGE_LEFTOVERS}"
      if ((purge_incomplete)) || [[ -n "${PURGE_LEFTOVERS}" ]]; then
        echo "The purge is incomplete: the keys were revoked, but local data remains. Deal with what is listed above by hand." >&2
        exit 1
      fi
    fi
    return
  fi
  echo "Kept profiles, credentials, and agent snapshots under ${config_dir}."
}


# The downloadMirror an administrator set in the CLI's managed policy, read
# only from where users cannot write (src/policy.ts reads the same places):
#   Linux    /etc/aiand/policy.json, a regular file owned by root
#   macOS    /Library/Managed Preferences/com.aiand.cli.plist, likewise
#   Windows  HKLM, then HKCU, \Software\Policies\aiand\cli (Git Bash)
# Sets POLICY_MIRROR to the URL (empty when no policy sets one) and
# POLICY_SOURCE to where it was read.
POLICY_SOURCE=""
POLICY_MIRROR=""
policy_download_mirror() {
  local file="" dir="" owner json="" value="" reg hive line out rc found_value
  local inherited="${AIAND_INSTALL_POLICY_PATH:-}" inherited_json="" inherited_value=""
  local reg_sz_re='^    downloadMirror    REG_SZ    (.*)$'
  local reg_other_re='^[[:space:]]+downloadMirror[[:space:]]+'
  # The old test policy path cannot select the managed file, but its mirror
  # remains restricted to the local release double.
  if [[ -n "${inherited}" && -f "${inherited}" && -r "${inherited}" ]]; then
    inherited_json="$(<"${inherited}")"
    if [[ "${inherited_json}" =~ \"downloadMirror\"[[:space:]]*:[[:space:]]*\"([^\"\\]+)\" ]]; then
      inherited_value="${BASH_REMATCH[1]}"
    fi
    if [[ -n "${inherited_value}" ]] && ! allowed_loopback_url "${inherited_value}"; then
      prebuilt_error "AIAND_INSTALL_POLICY_PATH is for the installer tests' loopback double; its downloadMirror must be a loopback URL"
      return 1
    fi
  fi
  case "$(uname -s)" in
    Linux) file='/etc/aiand/policy.json' ;;
    Darwin) file='/Library/Managed Preferences/com.aiand.cli.plist' ;;
    MINGW* | MSYS* | CYGWIN*)
      reg="${SYSTEMROOT:-${SystemRoot:-C:\\Windows}}/System32/reg.exe"
      if [[ ! -f "${reg}" ]]; then
        prebuilt_error "managed policy could not be read: ${reg} was not found"
        return 1
      fi
      # Machine policy wins over user policy, as in src/policy.ts.
      for hive in 'HKCU\Software\Policies\aiand\cli' 'HKLM\Software\Policies\aiand\cli'; do
        out=""
        rc=0
        out="$(MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' "${reg}" query "${hive}" /v downloadMirror 2>/dev/null)" || rc=$?
        if ((rc == 1)) && [[ -z "${out}" ]]; then
          continue
        fi
        if ((rc != 0)); then
          prebuilt_error "managed policy ${hive} could not be read with reg.exe"
          return 1
        fi
        found_value=0
        while IFS= read -r line; do
          line="${line%$'\r'}"
          if [[ "${line}" =~ ${reg_sz_re} ]]; then
            value="${BASH_REMATCH[1]}"
            POLICY_SOURCE="${hive}"
            found_value=1
            if [[ -z "${value}" ]]; then
              prebuilt_error "managed policy ${hive} has an invalid \"downloadMirror\" setting"
              return 1
            fi
          elif [[ "${line}" =~ ${reg_other_re} ]]; then
            prebuilt_error "managed policy ${hive} has an invalid \"downloadMirror\" setting (it must be a REG_SZ)"
            return 1
          fi
        done <<< "${out}"
        if ((found_value == 0)); then
          prebuilt_error "managed policy ${hive} has invalid reg.exe query output"
          return 1
        fi
      done
      POLICY_MIRROR="${value}"
      return 0
      ;;
    *) return 0 ;;
  esac
  dir="$(dirname "${file}")"
  if [[ -d "${dir}" && ! -x "${dir}" ]]; then
    prebuilt_error "managed policy ${file} could not be inspected"
    return 1
  fi
  [[ -e "${file}" || -L "${file}" ]] || return 0
  POLICY_SOURCE="${file}"
  if [[ -L "${file}" || ! -f "${file}" ]]; then
    prebuilt_error "managed policy ${file} must be a regular file owned by root"
    return 1
  fi
  owner="$(command -p stat -c %u "${file}" 2>/dev/null || command -p stat -f %u "${file}" 2>/dev/null)" || owner=''
  if [[ "${owner}" != 0 ]]; then
    prebuilt_error "managed policy ${file} must be a regular file owned by root"
    return 1
  fi
  if [[ "${file}" == *.plist ]]; then
    if [[ ! -r "${file}" ]] || ! json="$(/usr/bin/plutil -convert json -o - "${file}" 2>/dev/null)"; then
      prebuilt_error "managed policy ${file} could not be read with plutil"
      return 1
    fi
  else
    if [[ ! -r "${file}" ]] || ! json="$(<"${file}")"; then
      prebuilt_error "managed policy ${file} could not be read"
      return 1
    fi
  fi
  if [[ "${json}" =~ \"downloadMirror\"[[:space:]]*:[[:space:]]*\"([^\"\\]+)\" ]]; then
    value="${BASH_REMATCH[1]}"
  elif [[ "${json}" == *'"downloadMirror"'* ]]; then
    prebuilt_error "managed policy ${file} has an invalid \"downloadMirror\" setting"
    return 1
  fi
  POLICY_MIRROR="${value}"
}

usage() {
  echo "Usage: bash install.sh [update] [--channel stable|next] [--from <bundle>] [--mirror <url>] [--sums-sha256 <hex>] | bash install.sh uninstall [--force] [--purge]" >&2
  exit 1
}

# The channel a release install follows: --channel, else the one the install
# in place came from (a next build stays on next, unless AIAND_VERSION pins a
# release or --from names an offline bundle), else stable. Sets CHANNEL, and
# CHANNEL_CHOSEN=1 when the flag picked it. Only the flag switches to next: no
# environment variable does, so a shell set up by a checkout's .envrc cannot
# move an install onto next.
CHANNEL=stable
CHANNEL_CHOSEN=0
resolve_channel() {
  local flag="$1" picked="" installed
  picked="${flag}"
  if [[ -n "${picked}" ]]; then
    CHANNEL_CHOSEN=1
    case "${picked}" in
      stable | latest) CHANNEL=stable ;;
      next) CHANNEL=next ;;
      *)
        printf 'error: unknown channel %q; use stable or next\n' "${picked}" >&2
        usage
        ;;
    esac
  elif [[ -z "${AIAND_VERSION:-}" && -z "${FROM_PATH}" ]]; then
    # A pinned release or an offline bundle is a choice too: it leaves the next channel.
    installed="$(installed_version)"
    if [[ "${installed}" == *-next.* ]]; then
      CHANNEL=next
      log "Staying on the next channel (${installed} is a build of main); --channel stable goes back to releases"
    fi
  fi
  if [[ "${CHANNEL}" == next && -n "${AIAND_VERSION:-}" ]]; then
    echo "error: AIAND_VERSION picks a release, and the next channel the latest build of main; use one of them" >&2
    exit 1
  fi
}

main() {
  local update=0 channel_flag="" mirror="" mirror_flag=0 arg value
  if [[ "${1:-}" == "uninstall" ]]; then
    shift
    uninstall_cli "$@"
    return
  fi
  if [[ "${1:-}" == "update" ]]; then
    update=1
    shift
  fi
  while [[ $# -gt 0 ]]; do
    arg="$1"
    shift
    case "${arg}" in
      --channel=* | --from=* | --mirror=* | --sums-sha256=*) value="${arg#*=}"; arg="${arg%%=*}" ;;
      --channel | --from | --mirror | --sums-sha256)
        [[ $# -gt 0 ]] || usage
        value="$1"
        shift
        ;;
      *) usage ;;
    esac
    [[ -n "${value}" ]] || usage
    case "${arg}" in
      --channel)
        case "${value}" in
          stable | latest | next) channel_flag="${value}" ;;
          *)
            printf 'error: unknown channel %q; use stable or next\n' "${value}" >&2
            usage
            ;;
        esac
        ;;
      --from) FROM_PATH="${value}" ;;
      --mirror) mirror="${value}"; mirror_flag=1 ;;
      --sums-sha256) SUMS_PIN="${value}" ;;
    esac
  done
  if [[ -n "${AIAND_INSTALL_RELEASES_URL:-}" ]] && ! allowed_loopback_url "${AIAND_INSTALL_RELEASES_URL}"; then
    prebuilt_error "the release URL ${AIAND_INSTALL_RELEASES_URL} is not allowed in AIAND_INSTALL_RELEASES_URL, which is for the installer tests' loopback double; name a company mirror with --mirror"
    exit 1
  fi
  if [[ -n "${FROM_PATH}" && -n "${mirror}" ]]; then
    echo "error: --from installs an offline bundle with no network, and --mirror downloads from a mirror; use one of them" >&2
    exit 1
  fi
  if [[ -n "${FROM_PATH}" && -n "${channel_flag}" ]]; then
    echo "error: --from installs an offline bundle, and --channel picks a release channel; use one of them" >&2
    exit 1
  fi
  # This script's own install directory is the one to replace when it runs
  # from an install (the update notice runs it there), even a custom AIAND_DIR.
  if [[ -z "${AIAND_DIR:-}" && -n "${SCRIPT_DIR}" && -f "${SCRIPT_DIR}/${OWNERSHIP_MARKER}" ]] \
    && is_aiand_cli_package "${SCRIPT_DIR}/package.json"; then
    INSTALL_DIR="${SCRIPT_DIR}"
  fi
  # A bundle downloads nothing. Otherwise an administrator's downloadMirror
  # policy is the mirror, and --mirror may only repeat it.
  local policy_mirror="" from_policy=0
  if [[ -z "${FROM_PATH}" ]]; then
    policy_download_mirror || exit 1
    policy_mirror="${POLICY_MIRROR}"
    while [[ "${policy_mirror}" == */ ]]; do policy_mirror="${policy_mirror%/}"; done
    while [[ "${mirror}" == */ ]]; do mirror="${mirror%/}"; done
    if [[ -n "${policy_mirror}" ]]; then
      if [[ -n "${mirror}" && "${mirror}" != "${policy_mirror}" ]]; then
        prebuilt_error "managed policy sets downloadMirror to ${policy_mirror}, and --mirror names ${mirror}; leave out --mirror, or ask IT to change the policy"
        exit 1
      fi
      [[ -z "${mirror}" ]] && from_policy=1
      mirror="${policy_mirror}"
    fi
  fi
  if [[ -n "${mirror}" ]]; then
    while [[ "${mirror}" == */ ]]; do mirror="${mirror%/}"; done
    if ! allowed_download_base "${mirror}"; then
      if ((from_policy)); then
        prebuilt_error "managed policy ${POLICY_SOURCE} has a downloadMirror ${mirror} that is not allowed; it must be an https:// URL with no user name, password, query or fragment"
      else
        prebuilt_error "the download base ${mirror} is not allowed; use an https:// URL with no user name, password, query or fragment"
      fi
      exit 1
    fi
    RELEASES_URL="${mirror}"
    if ((from_policy)); then
      log "Downloading release files from ${mirror}, the downloadMirror managed policy"
    else
      log "Downloading release files from ${mirror}"
    fi
  fi
  recover_interrupted_swap
  remove_install_leftovers
  refuse_foreign_launcher "${HOME}/.local/bin/aiand"

  show_intro
  stage 1 'Checking platform and install location'
  stage 2 'Checking runtime and install route'
  resolve_channel "${channel_flag}"

  local source_dir from_clone=0 from_release=0 from_prebuilt=0 development=0
  # A checkout this script sits in installs itself (development), unless it
  # is the installer's own install, whose copy of this script must fetch a
  # release instead of rebuilding what is already there.
  # A bundle or a mirror on the command line says a release is wanted, even
  # from a checkout.
  local release_source=0
  if [[ -n "${FROM_PATH}" ]] || ((mirror_flag)); then release_source=1; fi
  if ((update == 0 && release_source == 0)) && [[ -n "${SCRIPT_DIR}" && ! -f "${SCRIPT_DIR}/${OWNERSHIP_MARKER}" ]] \
    && is_aiand_cli_package "${SCRIPT_DIR}/package.json"; then
    development=1
  elif ((update == 0 && release_source == 0)) && [[ -n "${SOURCE}" ]]; then
    development=1
  fi
  if ((development && CHANNEL_CHOSEN)); then
    echo "error: --channel picks a release to download, but this run builds ${SOURCE:-the checkout at ${SCRIPT_DIR}}; run the installer you downloaded, or 'install.sh update --channel ${CHANNEL}' from an install" >&2
    exit 1
  fi
  if ((development)); then
    ensure_toolchain
  else
    discover_windows_node
  fi

  if ((development)) && [[ -n "${SCRIPT_DIR}" && ! -f "${SCRIPT_DIR}/${OWNERSHIP_MARKER}" ]] \
    && is_aiand_cli_package "${SCRIPT_DIR}/package.json"; then
    stage 3 'Using the local checkout'
    require_tools npm
    source_dir="${SCRIPT_DIR}"
  elif ((development)) && [[ -n "${SOURCE}" ]]; then
    stage 3 "Cloning ${SOURCE} (development build, not a verified release)"
    require_tools git npm
    clone_to_staging
    source_dir="${STAGING_DIR}"
    from_clone=1
  else
    if [[ -n "${FROM_PATH}" ]]; then
      stage 3 'Reading the offline bundle'
    else
      stage 3 'Downloading the release'
    fi
    if node_meets_minimum; then
      fetch_release_to_staging
      from_release=1
    elif [[ "${CHANNEL}" == next ]]; then
      echo "error: the next channel installs builds of main from npm, which needs Node ${MIN_NODE_VERSION} or newer; there are no prebuilt executables for it. Install Node, or pass --channel stable to install the latest release. The existing installation was left unchanged." >&2
      exit 1
    else
      fetch_prebuilt_to_staging
      from_prebuilt=1
    fi
    source_dir="${STAGING_DIR}"
    from_clone=1
  fi

  if ((from_prebuilt)); then
    stage 4 'Verifying'
    verify_prebuilt_cli "${source_dir}" "${RELEASE_VERSION}"
  elif ((from_release)); then
    stage 4 'Verifying'
    verify_built_cli "${source_dir}" "${RELEASE_VERSION}"
  else
    stage 4 'Building and verifying'
    ensure_build "${source_dir}"
    verify_built_cli "${source_dir}"
  fi

  stage 5 'Activating the verified installation'
  local final_dir
  if ((from_clone)); then
    final_dir="${INSTALL_DIR}"
  else
    final_dir="${source_dir}"
  fi
  log "Installing CLI..."
  if ((from_clone)) && [[ -e "${final_dir}" && -n "$(ls -A -- "${final_dir}" 2>/dev/null)" ]]; then
    # An existing installation needs a layout-aware launcher before its swap.
    install_cli_launcher "${final_dir}"
    activate_staged_install "${source_dir}"
  else
    # A first activation cannot invalidate the old launcher: it may still point
    # at another checkout. Leave it alone until the new directory is in place.
    if ((from_clone)); then
      activate_staged_install "${source_dir}"
    fi
    install_cli_launcher "${final_dir}"
  fi
  add_bin_dir_to_path

  print_install_notes
  print_agent_summary "${final_dir}"
  show_installed_version "${HOME}/.local/bin/aiand"
  offer_login "${HOME}/.local/bin/aiand"
}

main "$@"
