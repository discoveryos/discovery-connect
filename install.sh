#!/usr/bin/env bash
#
# Discovery-Connect (dc) installer.
#
#   curl -fsSL https://raw.githubusercontent.com/discoveryos/discovery-connect/main/install.sh | bash
#
# Installs into ~/.local/share/discovery-connect and links the `dc` command in
# ~/.local/bin (or $PREFIX/bin on Termux). No sudo is required. Node.js >= 18 is
# used if present, otherwise a portable Node LTS is downloaded into the install
# directory. Termux uses its own `pkg install nodejs` build instead.
#
# Environment overrides:
#   DC_INSTALL_DIR   install location   (default: ~/.local/share/discovery-connect)
#   DC_BIN_DIR       launcher directory (default: ~/.local/bin, or $PREFIX/bin)
#   DC_REF           git ref/branch/tag (default: main)
#   DC_REPO          owner/repo         (default: discoveryos/discovery-connect)
#   DC_SOURCE_DIR    install from a local checkout instead of downloading
#   DC_NO_NODE_INSTALL=1  fail instead of downloading portable Node
#
# Options:
#   --dir <path>     install location
#   --bin <path>     launcher directory
#   --version <ref>  branch, tag, or commit to install
#   --from <path>    install from a local checkout
#   --uninstall      remove the app and launcher (keeps ~/.dc data)
#   --purge          with --uninstall, also remove the install directory
#   -h, --help       show this help

set -euo pipefail

is_termux() {
  case "${PREFIX:-}" in
    */com.termux/files/usr) return 0 ;;
  esac
  [ -n "${TERMUX_VERSION:-}" ] && return 0
  [ -d /data/data/com.termux/files/usr ] && return 0
  return 1
}

if is_termux; then
  DEFAULT_BIN_DIR="${PREFIX:-/data/data/com.termux/files/usr}/bin"
else
  DEFAULT_BIN_DIR="$HOME/.local/bin"
fi

REPO="${DC_REPO:-discoveryos/discovery-connect}"
REF="${DC_REF:-main}"
INSTALL_DIR="${DC_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/discovery-connect}"
BIN_DIR="${DC_BIN_DIR:-$DEFAULT_BIN_DIR}"
NODE_CHANNEL="${DC_NODE_CHANNEL:-latest-v22.x}"
SOURCE_DIR="${DC_SOURCE_DIR:-}"

UNINSTALL=0
PURGE=0
WORK_DIR=""

if [ -t 1 ]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_CYAN=$'\033[36m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
else
  C_RESET=""
  C_BOLD=""
  C_CYAN=""
  C_YELLOW=""
  C_RED=""
fi

info() { printf '%s==>%s %s\n' "$C_CYAN" "$C_RESET" "$*"; }
warn() { printf '%swarning:%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Discovery-Connect (dc) installer.

  curl -fsSL https://raw.githubusercontent.com/discoveryos/discovery-connect/main/install.sh | bash

Installs into ~/.local/share/discovery-connect and links the `dc` command in
~/.local/bin (or $PREFIX/bin on Termux). No sudo is required. Node.js >= 18 is
used if present, otherwise a portable Node LTS is downloaded into the install
directory. On Termux, Node.js is installed with `pkg install nodejs`.

Options:
  --dir <path>     install location   (default: ~/.local/share/discovery-connect)
  --bin <path>     launcher directory (default: ~/.local/bin)
  --version <ref>  branch, tag, or commit to install (default: main)
  --from <path>    install from a local checkout
  --uninstall      remove the app and launcher (keeps ~/.dc data)
  --purge          with --uninstall, also remove the install directory
  -h, --help       show this help

Environment:
  DC_INSTALL_DIR, DC_BIN_DIR, DC_REF, DC_REPO, DC_SOURCE_DIR,
  DC_NO_NODE_INSTALL=1
EOF
}

cleanup() {
  if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

download_to() {
  # download_to <url> <dest>
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 15 --max-time 300 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=2 --timeout=15 -O "$2" "$1"
  else
    die "curl or wget is required to download files"
  fi
}

download_stdout() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 15 "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=2 --timeout=15 -O - "$1"
  else
    die "curl or wget is required to download files"
  fi
}

have_node() {
  command -v node >/dev/null 2>&1 || return 1
  local major
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || return 1
  [ "$major" -ge 18 ] 2>/dev/null
}

verify_sha256() {
  # verify_sha256 <expected> <file>
  local expected="$1" file="$2"
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "$expected" "$file" | sha256sum -c - >/dev/null 2>&1
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s  %s\n' "$expected" "$file" | shasum -a 256 -c - >/dev/null 2>&1
  else
    warn "no sha256 tool found; skipping Node checksum verification"
    return 0
  fi
}

install_portable_node() {
  local os arch sums line expected file tmp
  case "$(uname -s)" in
    Linux)  os=linux ;;
    Darwin) os=darwin ;;
    *) return 1 ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64)   arch=x64 ;;
    aarch64|arm64)  arch=arm64 ;;
    armv7l)         arch=armv7l ;;
    ppc64le)        arch=ppc64le ;;
    s390x)          arch=s390x ;;
    *) return 1 ;;
  esac

  tmp="$WORK_DIR/node-download"
  mkdir -p "$tmp"
  info "fetching Node.js ($NODE_CHANNEL) for ${os}-${arch}"
  download_stdout "https://nodejs.org/dist/${NODE_CHANNEL}/SHASUMS256.txt" > "$tmp/SHASUMS256.txt" || return 1

  line=$(grep -E " node-v[0-9.]+-${os}-${arch}\.tar\.gz$" "$tmp/SHASUMS256.txt" | head -n 1 || true)
  [ -n "$line" ] || return 1
  expected="${line%% *}"
  file="${line##* }"

  download_to "https://nodejs.org/dist/${NODE_CHANNEL}/${file}" "$tmp/$file" || return 1
  verify_sha256 "$expected" "$tmp/$file" || {
    warn "Node.js checksum mismatch"
    return 1
  }

  tar -xzf "$tmp/$file" -C "$tmp" || return 1
  rm -rf "${INSTALL_DIR:?}/node"
  mkdir -p "$INSTALL_DIR"
  mv "$tmp/${file%.tar.gz}" "$INSTALL_DIR/node"

  export PATH="$INSTALL_DIR/node/bin:$PATH"
  NODE_BIN="$INSTALL_DIR/node/bin/node"
  NPM_BIN="$INSTALL_DIR/node/bin/npm"

  # Official Node builds are glibc-linked and do not run on every Linux platform
  # (notably Android/Termux or musl). Verify before we continue.
  if ! "$NODE_BIN" --version >/dev/null 2>&1; then
    warn "downloaded Node.js cannot run on this system"
    rm -rf "${INSTALL_DIR:?}/node"
    return 1
  fi
  if ! "$NPM_BIN" --version >/dev/null 2>&1; then
    warn "downloaded npm cannot run on this system"
    rm -rf "${INSTALL_DIR:?}/node"
    return 1
  fi

  info "installed Node.js $("$NODE_BIN" --version) into $INSTALL_DIR/node"
}

use_existing_node() {
  if have_node && command -v npm >/dev/null 2>&1; then
    NODE_BIN=$(command -v node)
    NPM_BIN=$(command -v npm)
    info "using Node.js $(node --version) at $NODE_BIN"
    return 0
  fi
  return 1
}

install_termux_node() {
  command -v pkg >/dev/null 2>&1 || return 1
  info "Termux detected; installing Node.js with pkg"
  pkg install -y nodejs </dev/null || return 1
  hash -r 2>/dev/null || true
  return 0
}

resolve_node() {
  if is_termux; then
    # Older versions of this installer downloaded a glibc Node build, which
    # cannot run on Android. Remove any leftover copy.
    if [ -d "$INSTALL_DIR/node" ]; then
      warn "removing incompatible Node.js build at $INSTALL_DIR/node"
      rm -rf "$INSTALL_DIR/node"
    fi
    if use_existing_node; then
      return 0
    fi

    if [ "${DC_NO_NODE_INSTALL:-0}" = "1" ]; then
      die "Node.js is required; install it with: pkg install nodejs"
    fi

    install_termux_node || true
    hash -r 2>/dev/null || true
    if use_existing_node; then
      return 0
    fi

    # Installed but broken (for example missing libicu after a partial
    # upgrade): try a reinstall before giving up.
    if command -v pkg >/dev/null 2>&1; then
      warn "repairing the Termux Node.js package"
      pkg install -y --reinstall nodejs </dev/null >/dev/null 2>&1 || true
      hash -r 2>/dev/null || true
      if use_existing_node; then
        return 0
      fi
    fi

    cat >&2 <<'MSG'
error: Node.js on Termux is not usable.
  Run these, then re-run the installer:
    pkg update
    pkg upgrade -y
    pkg install --reinstall nodejs
MSG
    exit 1
  fi

  if use_existing_node; then
    return 0
  fi

  if [ "${DC_NO_NODE_INSTALL:-0}" = "1" ]; then
    die "Node.js >= 18 and npm are required; install them and re-run"
  fi

  warn "Node.js >= 18 / npm not found; downloading a portable Node.js"
  if ! install_portable_node; then
    die "could not install Node.js automatically; install Node.js >= 18 and re-run"
  fi
}

fetch_source() {
  local dest="$1"
  if [ -n "$SOURCE_DIR" ]; then
    [ -d "$SOURCE_DIR" ] || die "source directory not found: $SOURCE_DIR"
    info "installing from local checkout: $SOURCE_DIR"
    ( cd "$SOURCE_DIR" && tar \
        --exclude='./.git' \
        --exclude='./node_modules' \
        --exclude='./dist' \
        --exclude='./tmp' \
        -cf - . ) | tar -xf - -C "$APP_DIR"
    return 0
  fi

  info "downloading ${REPO}@${REF}"
  if ! download_to "https://codeload.github.com/${REPO}/tar.gz/${REF}" "$dest"; then
    warn "ref '${REF}' failed as a branch; retrying as a tag"
    download_to "https://codeload.github.com/${REPO}/tar.gz/refs/tags/${REF}" "$dest"
  fi
  tar -xzf "$dest" -C "$APP_DIR" --strip-components=1
}

write_launcher() {
  mkdir -p "$BIN_DIR" || die "cannot create $BIN_DIR"
  [ -w "$BIN_DIR" ] || die "cannot write to $BIN_DIR (set DC_BIN_DIR to a writable directory)"

  cat > "$BIN_DIR/dc" <<EOF
#!/bin/sh
# discovery-connect launcher (generated by install.sh)
exec "$NODE_BIN" "$APP_DIR/dist/src/index.js" "\$@"
EOF
  chmod +x "$BIN_DIR/dc"
}

# ------------------------------------------------------------------ arguments

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --dir)
      [ $# -ge 2 ] || die "--dir needs a path"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --bin)
      [ $# -ge 2 ] || die "--bin needs a path"
      BIN_DIR="$2"
      shift 2
      ;;
    --version)
      [ $# -ge 2 ] || die "--version needs a ref"
      REF="$2"
      shift 2
      ;;
    --from)
      [ $# -ge 2 ] || die "--from needs a path"
      SOURCE_DIR="$2"
      shift 2
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --purge)
      PURGE=1
      shift
      ;;
    *)
      die "unknown option: $1 (try --help)"
      ;;
  esac
done

APP_DIR="$INSTALL_DIR/app"

# ----------------------------------------------------------------- uninstall

if [ "$UNINSTALL" = "1" ]; then
  info "removing $APP_DIR"
  rm -rf "$APP_DIR"

  if [ -f "$BIN_DIR/dc" ] && grep -q "discovery-connect launcher" "$BIN_DIR/dc" 2>/dev/null; then
    info "removing launcher $BIN_DIR/dc"
    rm -f "$BIN_DIR/dc"
  fi

  if [ "$PURGE" = "1" ]; then
    info "removing $INSTALL_DIR"
    rm -rf "$INSTALL_DIR"
  else
    rmdir "$INSTALL_DIR" 2>/dev/null || true
  fi

  info "kept your identity, chats, and inbox in ${DC_HOME:-$HOME/.dc}"
  exit 0
fi

# ------------------------------------------------------------------- install

if [ "$PURGE" = "1" ]; then
  die "--purge only makes sense with --uninstall"
fi

need_cmd tar
need_cmd mktemp

WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/dc-install.XXXXXX")

resolve_node

info "installing into $INSTALL_DIR"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR"
fetch_source "$WORK_DIR/source.tar.gz"

(
  cd "$APP_DIR"
  info "installing dependencies"
  "$NPM_BIN" install --no-audit --no-fund --loglevel=error </dev/null
  info "building"
  "$NPM_BIN" run build </dev/null
  info "pruning dev dependencies"
  "$NPM_BIN" prune --omit=dev --no-audit --no-fund --loglevel=error </dev/null >/dev/null 2>&1 || true
)

[ -f "$APP_DIR/dist/src/index.js" ] || die "build did not produce dist/src/index.js"
chmod +x "$APP_DIR/dist/src/index.js"

write_launcher

INSTALLED_VERSION=$("$BIN_DIR/dc" --version 2>/dev/null | sed 's/^dc //' || true)

printf '\n'
info "${C_BOLD}dc installed${C_RESET} ${INSTALLED_VERSION}"
printf '    binary:  %s\n' "$BIN_DIR/dc"
printf '    source:  %s\n' "$APP_DIR"
printf '    data:    %s\n' "${DC_HOME:-$HOME/.dc}"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    printf '\n'
    warn "$BIN_DIR is not on your PATH. Add this to your shell profile:"
    printf '\n    export PATH="%s:$PATH"\n\n' "$BIN_DIR"
    ;;
esac

printf 'start with:  %sdc%s\n' "$C_BOLD" "$C_RESET"
printf 'docs:        https://github.com/%s\n' "$REPO"
