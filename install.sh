#!/bin/sh
# Perch's installer (task 4.3). One binary, checksum-checked, on your PATH:
#
#   curl -fsSL https://raw.githubusercontent.com/12burb/perch/main/install.sh | sh
#
# Options, as environment variables:
#   PERCH_VERSION=v0.2.0        install that release instead of the newest
#   PERCH_INSTALL_DIR=…         where to put it (default: /usr/local/bin when writable, else ~/.local/bin)
#   PERCH_REPO=owner/repo       somewhere other than 12burb/perch
#   PERCH_REQUIRE_SIGNATURE=1   stop unless cosign can verify the release's signature
#   PERCH_ALLOW_UNSIGNED=1      with cosign here, still install a release that published no signature
#   PERCH_STALL_SECONDS=30      give up on a download that has all but stopped for that long
#   PERCH_RELEASES_API=… / PERCH_DOWNLOAD_BASE=…   a mirror, or a stand-in release server in a test
#
# It never installs what it cannot check: the binary must match the SHA256SUMS the release
# published. Those checksums are themselves signed by the release workflow (cosign, keyless), and
# where cosign is on this machine the signature has to be there and hold. What passed is run once,
# beside the perch it is for, and only then takes its place, in one step: whatever goes wrong before
# that, a perch that was here still is.
set -eu

repo="${PERCH_REPO:-12burb/perch}"
api="${PERCH_RELEASES_API:-https://api.github.com/repos/${repo}/releases}"
stall="${PERCH_STALL_SECONDS:-30}"
identity="^https://github\.com/${repo}/\.github/workflows/release\.yml@"
issuer="https://token.actions.githubusercontent.com"

say() { printf '%s\n' "$*" >&2; }
die() { say "perch: $*"; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "this installer needs $1"; }

need curl

# download <url> <file>: the URL into the file, tried again when what went wrong may pass. `why` says
# what went wrong in the end. The loop is ours because curl's own --retry leaves out a connection that
# is cut, and the option that adds it is unknown to older curls and asks for a missing file four times.
why=""
download() {
  attempt=1
  while :; do
    curled=0
    status="$(curl -sSL --connect-timeout 15 --speed-limit 1024 --speed-time "$stall" \
      -o "$2" -w '%{http_code}' "$1")" || curled=$?
    case "$curled" in
      0) why="HTTP $status" ;;
      23) why="it could not be written; is the disk full?" ;;
      *) why="the connection failed, curl $curled" ;;
    esac
    case "$curled:$status" in
      0:2?? | 0:000) return 0 ;;
      23:*) return 1 ;;
      0:408 | 0:429) ;;
      0:4??) return 1 ;;
    esac
    [ "$attempt" -lt 4 ] || return 1
    say "perch: ${why}; trying again"
    sleep "$attempt"
    attempt=$((attempt + 1))
  done
}

os="$(uname -s)"
arch="$(uname -m)"
case "$os" in
  Linux) platform=linux ;;
  Darwin) platform=darwin ;;
  *) die "there is no Perch binary for $os — on Windows run install.ps1" ;;
esac
case "$arch" in
  x86_64 | amd64) cpu=x64 ;;
  arm64 | aarch64) cpu=arm64 ;;
  *) die "there is no Perch binary for $arch" ;;
esac
# A terminal under Rosetta says x86_64 on an Apple silicon Mac.
if [ "$platform-$cpu" = darwin-x64 ] &&
  [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
  cpu=arm64
fi
asset="perch-${platform}-${cpu}"

tmp="$(mktemp -d)"
staged=""
trap 'rm -rf "$tmp"; [ -z "$staged" ] || rm -f "$staged"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

version="${PERCH_VERSION:-}"
if [ -z "$version" ]; then
  download "${api}/latest" "$tmp/latest" || die "could not ask ${api}/latest for the newest release (${why})"
  version="$(sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' "$tmp/latest" | head -n 1)"
  [ -n "$version" ] || die "could not work out the newest release from ${api}/latest"
fi
base="${PERCH_DOWNLOAD_BASE:-https://github.com/${repo}/releases/download}/${version}"

dir="${PERCH_INSTALL_DIR:-}"
if [ -z "$dir" ]; then
  if [ -w /usr/local/bin ] 2>/dev/null; then dir=/usr/local/bin; else dir="$HOME/.local/bin"; fi
fi
mkdir -p "$dir"
dir="$(cd "$dir" && pwd)"
[ ! -d "$dir/perch" ] || die "${dir}/perch is a directory, so perch cannot go there; nothing was installed"
# Beside its place rather than in /tmp: from there the last step would be a copy, which can stop half-way.
staged="$dir/.perch.new.$$"
(: >"$staged") 2>/dev/null || die "cannot write to ${dir}; choose another place with PERCH_INSTALL_DIR"

say "perch: downloading ${asset} ${version}"
download "${base}/${asset}" "$staged" || die "could not download ${base}/${asset} (${why}); nothing was installed"
download "${base}/SHA256SUMS" "$tmp/SHA256SUMS" ||
  die "could not download the checksums of ${version} (${why}); nothing was installed"

# The checksum is the whole point of this script: nothing is installed unless it matches.
expected="$(grep -E "[[:space:]]\*?${asset}\$" "$tmp/SHA256SUMS" | awk '{print $1}' | head -n 1)"
[ -n "$expected" ] || die "SHA256SUMS has no line for ${asset}"
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$staged" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  actual="$(shasum -a 256 "$staged" | awk '{print $1}')"
else
  die "this installer needs sha256sum or shasum"
fi
[ "$expected" = "$actual" ] || die "${asset} does not match the checksum ${version} published"

# And the signature over those checksums, where this machine can check it. A signature that is not
# there is no better than one that does not hold: whoever can change a file can leave one out.
signed=no
if ! command -v cosign >/dev/null 2>&1; then
  say "perch: the checksum matched; install cosign to check the signature too"
elif download "${base}/SHA256SUMS.sig" "$tmp/SHA256SUMS.sig" &&
  download "${base}/SHA256SUMS.pem" "$tmp/SHA256SUMS.pem"; then
  cosign verify-blob \
    --signature "$tmp/SHA256SUMS.sig" \
    --certificate "$tmp/SHA256SUMS.pem" \
    --certificate-identity-regexp "$identity" \
    --certificate-oidc-issuer "$issuer" \
    "$tmp/SHA256SUMS" >/dev/null 2>&1 ||
    die "the signature over SHA256SUMS is not ${repo}'s release workflow; nothing was installed"
  signed=yes
  say "perch: the checksums are signed by ${repo}'s release workflow"
elif [ "$why" != "HTTP 404" ]; then
  die "could not download the signature over the checksums (${why}); nothing was installed"
elif [ "${PERCH_ALLOW_UNSIGNED:-}" = 1 ]; then
  say "perch: ${version} published no signature over its checksums; PERCH_ALLOW_UNSIGNED says to go on"
else
  die "${version} published no signature over its checksums; nothing was installed. Every release since v0.3.0 has one; for an older one, PERCH_ALLOW_UNSIGNED=1 goes by the checksum alone"
fi
if [ "${PERCH_REQUIRE_SIGNATURE:-}" = "1" ] && [ "$signed" != "yes" ]; then
  die "PERCH_REQUIRE_SIGNATURE is set and the signature could not be checked; nothing was installed"
fi

# The mode is named, so it does not depend on whose umask this runs under. Then the binary is asked
# its version, from a directory that is nobody's project.
chmod 755 "$staged"
ran=0
said="$(cd / && "$staged" --version 2>&1)" || ran=$?
# The last line is the answer; Bun may have a warning about the processor before it.
answer="$(printf '%s\n' "$said" | tail -n 1)"
# What v0.3.0 and older say: it runs, and has no such question yet.
case "$ran:$said" in "2:unknown command: --version"*) ran=0 answer="${version#v}" ;; esac
case "$ran:$answer" in
  "0:${version#v}" | 0:*" ${version#v}") ;;
  0:*) die "what ${version} published as ${asset} says it is ${answer}; nothing was installed" ;;
  *)
    say "$said"
    if [ "$platform" = linux ]; then
      say "perch: the Linux binary needs glibc (Alpine and others on musl have none) and, on x64, a CPU with AVX2."
      say "perch: the container image needs neither: https://github.com/${repo}/blob/main/docs/docker.md"
    fi
    die "${asset} ${version} does not run on this machine (exit ${ran}); nothing was installed"
    ;;
esac

mv -f "$staged" "$dir/perch"
staged=""
say "perch: installed ${version} to ${dir}/perch"

case ":$PATH:" in
  *":$dir:"*) ;;
  *) say "perch: add ${dir} to your PATH to run it by name" ;;
esac
say "perch: next — perch dev   (laptop mode on this machine)"
