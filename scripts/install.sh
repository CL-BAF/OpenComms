#!/bin/sh
# Linux x86_64 per-user installer. Verify before replacing. Never start services.
set -eu
umask 077
export LC_ALL=C
unset OPENCOMMS_VERSION TAR_OPTIONS GZIP
REPO="CL-BAF/OpenComms"
RELEASES_BASE="https://github.com/$REPO/releases/download"

usage() {
  cat <<'EOF'
Usage: install.sh [--version vX.Y.Z] [--bin-dir <dir>] [--exe <path>] [--project <dir>] [--service] [--uninstall] [--no-path-edit]

  (no flags)          Download and verify the latest release, install to ~/.local/bin
  --version vX.Y.Z    Pin the requested release and check the executable version
  --bin-dir <dir>     Absolute directory (default $OPENCOMMS_INSTALL_DIR or ~/.local/bin)
  --exe <path>        Use a trusted local executable instead of downloading
  --project <dir>     Existing project directory required with --service
  --service           Write the OpenComms console systemd user unit, without enabling it
  --uninstall         Remove only unchanged files listed by this installer's receipt
  --no-path-edit      Leave ~/.profile unchanged

Set OPENCOMMS_ALLOW_DOWNGRADE=1 to explicitly permit an older release.
The remote node daemon is unavailable in this build.
EOF
}

fail() { printf 'install.sh: %s\n' "$1" >&2; exit 1; }
info() { printf '[opencomms-install] %s\n' "$1"; }
warn() { printf 'install.sh: %s\n' "$1" >&2; }
require_cmd() { command -v "$1" >/dev/null 2>&1 || fail "required command '$1' is unavailable."; }

version_arg=""
bin_dir=${OPENCOMMS_INSTALL_DIR:-"${HOME:-}/.local/bin"}
exe_override=""
project_arg=""
service=0
uninstall=0
edit_path=1
seen_options=" "
while [ "$#" -gt 0 ]; do
  case "$1" in
    --version|--bin-dir|--exe|--project)
      case "$seen_options" in *" $1 "*) fail "Specify $1 only once." ;; esac
      seen_options="$seen_options$1 "
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$1 requires a value."
      case "$2" in --*) fail "$1 requires a value." ;; esac
      case "$1" in
        --version) version_arg=$2 ;;
        --bin-dir) bin_dir=$2 ;;
        --exe) exe_override=$2 ;;
        --project) project_arg=$2 ;;
      esac
      shift 2 ;;
    --service) service=1; shift ;;
    --node-daemon) fail "--node-daemon is unsupported. No daemon runtime is shipped. Use --service --project <dir> for the local console." ;;
    --uninstall) uninstall=1; shift ;;
    --no-path-edit) edit_path=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown argument: $1. Run install.sh --help." ;;
  esac
done

[ "$(uname -s)" = Linux ] || fail "Linux only. On Windows use the matching OpenComms installer."
[ "$(uname -m)" = x86_64 ] || fail "Only Linux x86_64 is supported."
[ -n "${HOME:-}" ] || fail "Set HOME to the user's home directory."
if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ]; then fail "Run this per-user installer without elevation."; fi
if [ "$uninstall" = 1 ] && { [ "$service" = 1 ] || [ -n "$version_arg$exe_override$project_arg" ]; }; then
  fail "Do not combine --uninstall with install options."
fi
for tool in realpath sha256sum awk stat; do require_cmd "$tool"; done

valid_version() {
  case "$1" in ''|*[!0-9.]*) return 1 ;; esac
  printf '%s\n' "$1" | grep -Eq '^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}$'
}
check_tag() {
  case "$1" in v*) valid_version "${1#v}" && return 0 ;; esac
  fail "expected a stable vX.Y.Z release tag."
}
valid_hash() {
  case "$1" in *[!a-fA-F0-9]*) return 1 ;; esac
  [ "${#1}" = 64 ]
}
file_hash() {
  digest=$(sha256sum < "$1") || return 1
  printf '%s' "${digest%% *}"
}
# Values flow into a double-quoted PATH entry and systemd directives. Reject
# expansions, separators, control characters and any redirected destination.
safe_dir() {
  case "$1" in /*) ;; *) fail "Use an absolute path for $2." ;; esac
  case "$1" in
    /|*[[:cntrl:]]*|*:*|*'%'*|*'$'*|*'"'*|*'\'*|*"$(printf '\140')"*|*'@PROJECT_DIR@'*|*'@BIN@'*) fail "Unsafe path for $2." ;;
  esac
  [ ! -L "$1" ] && [ "$(realpath -m -- "$1")" = "$1" ] || fail "Use a canonical, unlinked path for $2."
  if [ -e "$1" ] && [ ! -d "$1" ]; then fail "$2 must be a directory."; fi
}
regular_or_missing() {
  [ ! -L "$1" ] || fail "Refusing a linked file: $1"
  if [ -e "$1" ]; then
    [ -f "$1" ] && [ "$(stat -c %h -- "$1")" = 1 ] && [ "$(stat -c %u -- "$1")" = "$(id -u)" ] ||
      fail "Expected a regular file owned only by this user: $1"
  fi
}

# Recheck ownership after slow downloads or candidate probes. A user can
# edit the unit or receipt without taking the OpenComms installer lock.
unchanged_file() {
  regular_or_missing "$1"
  if [ "$2" = "-" ]; then
    [ ! -e "$1" ] || fail "A new file appeared during installation: $1"
  else
    [ -f "$1" ] && [ "$(file_hash "$1")" = "$2" ] || fail "File changed during installation: $1"
  fi
}

[ -z "$version_arg" ] || check_tag "$version_arg"
bin_dir=${bin_dir%/}
safe_dir "$bin_dir" "--bin-dir"
target="$bin_dir/opencomms"
receipt="$bin_dir/.opencomms-install"
unit_dir="${XDG_CONFIG_HOME:-"$HOME/.config"}/systemd/user"
unit="$unit_dir/opencomms.service"
profile="$HOME/.profile"
if [ "$service" = 1 ]; then
  [ -n "$project_arg" ] && [ -d "$project_arg" ] || fail "--project <existing dir> is required with --service."
  case "$project_arg" in *[[:cntrl:]]*) fail "Unsafe project path." ;; esac
  # Preserve trailing whitespace through command substitution. systemd strips it
  # from single-path directives, unlike quoted arguments in ExecStart.
  case "$project_arg" in /*) ;; *) project_arg="./$project_arg" ;; esac
  project=$(CDPATH= cd -P -- "$project_arg" && printf '%s/' "$PWD") || fail "Cannot resolve project directory."
  project=${project%/}
  case "$project" in *[[:space:]]) fail "The service project path cannot end in whitespace." ;; esac
  safe_dir "$project" "--project"
  safe_dir "$unit_dir" "systemd directory"
  script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
  template=""
  for source in "$script_dir/opencomms.service" "$script_dir/../installer/linux/opencomms.service"; do
    if [ -f "$source" ] && [ ! -L "$source" ]; then template=$source; break; fi
  done
  [ -n "$template" ] || fail "Use --service from a checkout or extracted tarball that includes opencomms.service."
fi
if [ "$uninstall" = 0 ]; then
  for tool in mktemp timeout sort; do require_cmd "$tool"; done
  if [ -n "$exe_override" ]; then
    [ -f "$exe_override" ] && [ ! -L "$exe_override" ] || fail "--exe requires a trusted regular file."
  else
    require_cmd tar
    if command -v curl >/dev/null 2>&1; then fetcher=curl
    elif command -v wget >/dev/null 2>&1; then fetcher=wget
    else fail "Install curl or wget, or use --exe."; fi
  fi
  if [ "$edit_path" = 1 ]; then
    safe_dir "$HOME" HOME
    regular_or_missing "$profile"
  fi
elif [ ! -d "$bin_dir" ]; then
  info "Nothing installed at $target."
  exit 0
fi

fetch() {
  attempt=1
  while [ "$attempt" -le 3 ]; do
    if (
      # Bound even chunked responses. The shell's block unit is platform-specific.
      ulimit -f 409600
      case "$fetcher" in
        curl) curl -q -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 120 --max-filesize 209715200 -o "$2" "$1" ;;
        wget) wget -q --https-only --timeout=30 --tries=1 -O "$2" "$1" ;;
      esac
    ) && [ "$(wc -c < "$2")" -le "$3" ]; then return 0; fi
    case "$attempt" in 1) sleep 2 ;; 2) sleep 8 ;; esac
    attempt=$((attempt+1))
  done
  fail "could not download a bounded response from $1 after three attempts."
}

restore_file() {
  if [ ! -L "$1" ] && [ -f "$1" ] && [ "$(file_hash "$1")" = "$2" ]; then
    if [ -f "$3" ]; then
      if mv -fT -- "$3" "$1"; then warn "Restored previous $1"; return 0; fi
    elif rm -f -- "$1"; then warn "Removed failed new file $1"; return 0
    fi
  fi
  preserve=1
  warn "Rollback incomplete for $1. Inspect the target and staging files before retrying."
}

stage=""
unit_stage=""
binary_pending=0
unit_pending=0
preserve=0
lock="$bin_dir/.opencomms-install.lock"
cleanup() {
  set +e
  if [ "$unit_pending" = 1 ]; then restore_file "$unit" "$unit_sum" "$unit_stage/previous"; fi
  if [ "$binary_pending" = 1 ]; then restore_file "$target" "$new_sum" "$stage/previous"; fi
  if [ "$preserve" = 1 ]; then
    warn "Recovery files retained in $stage $unit_stage"
  else
    if [ -n "$stage" ]; then
      rm -f -- "$stage/new" "$stage/previous" "$stage/receipt" "$stage/release.json" "$stage/download" "$stage/SHA256SUMS" "$stage/members"
      rmdir -- "$stage" || warn "Inspect remaining files in $stage"
    fi
    if [ -n "$unit_stage" ]; then
      rm -f -- "$unit_stage/new" "$unit_stage/previous"
      rmdir -- "$unit_stage" || warn "Inspect remaining files in $unit_stage"
    fi
  fi
  rmdir -- "$lock" || warn "Inspect installer lock at $lock"
}

mkdir -p -- "$bin_dir" || fail "Cannot create $bin_dir."
safe_dir "$bin_dir" "--bin-dir"
mkdir -- "$lock" 2>/dev/null || fail "Cannot acquire $lock. Check permissions and active or interrupted installs."
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
regular_or_missing "$target"
regular_or_missing "$receipt"
old_version=""
old_sum=""
receipt_before="-"
unit_before="-"
target_before="-"
unit_sum="-"
if [ -f "$receipt" ]; then
  receipt_before=$(file_hash "$receipt")
  [ "$(wc -c < "$receipt")" -le 512 ] && [ "$(wc -l < "$receipt")" -eq 4 ] || fail "Invalid installer receipt: $receipt"
  {
    IFS= read -r marker
    IFS= read -r old_version
    IFS= read -r old_sum
    IFS= read -r unit_sum
  } < "$receipt"
  [ "$marker" = opencomms-linux-v1 ] && valid_version "$old_version" && valid_hash "$old_sum" || fail "Invalid installer receipt: $receipt"
  [ "$unit_sum" = "-" ] || valid_hash "$unit_sum" || fail "Invalid service checksum in $receipt"
fi
if [ -f "$target" ]; then
  target_before=$(file_hash "$target")
  [ -n "$old_sum" ] || fail "Untracked executable at $target. Inspect and move it aside before installing. Use the original installer to remove older versions."
  [ "$(file_hash "$target")" = "$old_sum" ] || fail "Modified executable at $target. Inspect it before continuing."
fi
if [ "$service" = 1 ] || { [ "$uninstall" = 1 ] && [ "$unit_sum" != "-" ]; }; then
  safe_dir "$unit_dir" "systemd directory"
  regular_or_missing "$unit"
  if [ -f "$unit" ]; then
    unit_before=$(file_hash "$unit")
    [ "$unit_before" = "$unit_sum" ] || fail "Untracked or modified service file: $unit"
  fi
fi
if [ "$uninstall" = 1 ]; then
  if [ ! -f "$receipt" ]; then info "No tracked installation at $target."; exit 0; fi
  unchanged_file "$receipt" "$receipt_before"
  unchanged_file "$target" "$target_before"
  if [ "$unit_sum" != "-" ]; then
    unchanged_file "$unit" "$unit_before"
    printf 'If enabled, stop the console with: systemctl --user disable --now opencomms\n'
    rm -f -- "$unit"
    printf 'Refresh user services with: systemctl --user daemon-reload\n'
  fi
  rm -f -- "$target"
  rm -f -- "$receipt"
  info "Removed tracked files. Project data and shell profiles are unchanged."
  exit 0
fi

# Stage on the destination filesystem. Never unlink a reserved staging name
# before use. The shared lock also excludes concurrent CLI self-updates.
stage=$(mktemp -d "$bin_dir/.opencomms-stage-XXXXXXXX") || fail "Cannot create staging directory."
candidate="$stage/new"
if [ -n "$exe_override" ]; then
  cp -- "$exe_override" "$candidate"
else
  if [ -z "$version_arg" ]; then
    fetch "https://api.github.com/repos/$REPO/releases/latest" "$stage/release.json" 1048576
    version_arg=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$stage/release.json")
    check_tag "$version_arg"
  fi
  asset="opencomms-linux-${version_arg#v}-x86_64.tar.gz"
  base="$RELEASES_BASE/$version_arg"
  fetch "$base/SHA256SUMS" "$stage/SHA256SUMS" 1048576
  manifest_hash=$(awk -v wanted="$asset" '{sub(/\r$/, "")} $2 == wanted {count++; hash=$1; if (NF != 2) bad=1} END {if (count != 1 || bad) exit 1; print hash}' "$stage/SHA256SUMS") ||
    fail "release checksum manifest must contain exactly one entry for $asset."
  valid_hash "$manifest_hash" || fail "release checksum entry is malformed."
  fetch "$base/$asset" "$stage/download" 209715200
  [ "$(file_hash "$stage/download")" = "$(printf '%s' "$manifest_hash" | tr A-F a-f)" ] || fail "checksum verification FAILED for $asset. Nothing was installed."
  tar -tvzf "$stage/download" -- opencomms/opencomms > "$stage/members" || fail "Cannot inspect archive."
  awk 'NR != 1 || substr($0,1,1) != "-" || $NF != "opencomms/opencomms" {bad=1} END {if (NR != 1 || bad) exit 1}' "$stage/members" ||
    fail "Archive must contain exactly one regular opencomms/opencomms file."
  (ulimit -f 409600; tar -xOzf "$stage/download" -- opencomms/opencomms) > "$candidate" || fail "Cannot extract executable."
fi

[ -s "$candidate" ] && [ "$(wc -c < "$candidate")" -le 209715200 ] || fail "Invalid executable size."
chmod 755 -- "$candidate"
new_sum=$(file_hash "$candidate")
probe() {
  output=$(timeout 30 "$1" version 2>/dev/null) || return 1
  case "$output" in "opencomms "*) ;; *) return 1 ;; esac
  part=${output#opencomms }
  part=${part%% *}
  valid_version "$part" || return 1
  printf '%s' "$part"
}
new_version=$(probe "$candidate") || fail "Candidate failed version validation before installation."
[ -z "$version_arg" ] || [ "$version_arg" = "v$new_version" ] || fail "Candidate version does not match $version_arg."
if [ -n "$old_version" ] && [ "$new_version" != "$old_version" ] && [ "${OPENCOMMS_ALLOW_DOWNGRADE:-0}" != 1 ]; then
  first=$(printf '%s\n%s\n' "$new_version" "$old_version" | sort -V | head -n 1)
  [ "$first" != "$new_version" ] || fail "Refusing downgrade from $old_version to $new_version. Set OPENCOMMS_ALLOW_DOWNGRADE=1 to override."
fi
(cd "$stage" && timeout 30 "$candidate" doctor --project "$stage" >/dev/null 2>&1) || fail "Candidate failed doctor before installation."
[ "$(file_hash "$candidate")" = "$new_sum" ] || fail "Candidate changed during validation."

if [ "$service" = 1 ]; then
  mkdir -p -- "$unit_dir"
  safe_dir "$unit_dir" "systemd directory"
  unit_stage=$(mktemp -d "$unit_dir/.opencomms-unit-XXXXXXXX") || fail "Cannot stage the user service."
  escape_sed() { printf '%s' "$1" | sed 's/[&|]/\\&/g'; }
  sed -e "s|@BIN@|$(escape_sed "$target")|g" -e "s|@PROJECT_DIR@|$(escape_sed "$project")|g" -- "$template" > "$unit_stage/new"
  unchanged_file "$unit" "$unit_before"
  if [ -f "$unit" ]; then
    cp -p -- "$unit" "$unit_stage/previous"
    [ "$(file_hash "$unit_stage/previous")" = "$unit_sum" ] || fail "Service changed during installation."
  fi
  unit_sum=$(file_hash "$unit_stage/new")
fi
printf 'opencomms-linux-v1\n%s\n%s\n%s\n' "$new_version" "$new_sum" "$unit_sum" > "$stage/receipt"
regular_or_missing "$target"
if [ -f "$target" ]; then
  cp -p -- "$target" "$stage/previous"
  [ "$(file_hash "$stage/previous")" = "$old_sum" ] || fail "Executable changed during installation."
fi
unchanged_file "$target" "$target_before"
unchanged_file "$receipt" "$receipt_before"
mv -fT -- "$candidate" "$target" || fail "Atomic replacement failed. Check permissions."
binary_pending=1
[ "$(probe "$target")" = "$new_version" ] && [ "$(file_hash "$target")" = "$new_sum" ] || fail "Post-install validation failed."
if [ "$service" = 1 ]; then
  unchanged_file "$unit" "$unit_before"
  mv -fT -- "$unit_stage/new" "$unit" || fail "Cannot install user service."
  unit_pending=1
fi
unchanged_file "$receipt" "$receipt_before"
mv -fT -- "$stage/receipt" "$receipt" || fail "Cannot save installer receipt."
binary_pending=0
unit_pending=0

if [ "$edit_path" = 1 ]; then
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *)
      line=$(printf 'export PATH="$PATH:%s"' "$bin_dir")
      regular_or_missing "$profile"
      if ! grep -qsFx -- "$line" "$profile"; then
        printf '\n# OpenComms CLI\n%s\n' "$line" >> "$profile" || warn "Could not update $profile. Add $bin_dir to PATH manually."
      fi
      info "For this shell run: $line" ;;
  esac
fi
if [ "$service" = 1 ]; then
  info "Console unit written to $unit"
  printf 'Enable it with:\n  systemctl --user daemon-reload\n  systemctl --user enable --now opencomms\n'
fi
info "Installed OpenComms $new_version at $target"
printf 'Try: opencomms version && opencomms doctor\n'
printf 'Updates: opencomms update (or re-run this installer)\n'
