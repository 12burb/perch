# Installing Perch

Perch is one file. There is no installer to click through, no account to make, and nothing to pay
for: you download a binary, run `perch dev`, and you have a Perch (task 4.3).

## The one-liners

**macOS and Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/12burb/perch/main/install.sh | sh
perch dev
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/12burb/perch/main/install.ps1 | iex
perch dev
```

Both scripts work out which binary this machine wants, download it from the newest release, check
it, see that it runs here, and put it somewhere on your PATH. Then `perch dev` runs api, web and an in-process runner on
PGlite in `~/.perch` (`%USERPROFILE%\.perch` on Windows) and prints a URL.

| Variable | What it does |
|---|---|
| `PERCH_VERSION` | install that release (`v0.2.0`) instead of the newest |
| `PERCH_INSTALL_DIR` | where to put the binary (default `/usr/local/bin` when writable, else `~/.local/bin`; `%LOCALAPPDATA%\Perch\bin` on Windows) |
| `PERCH_REQUIRE_SIGNATURE=1` | stop unless cosign can verify the release's signature |
| `PERCH_ALLOW_UNSIGNED=1` | with cosign installed, still install a release that published no signature (v0.2.0 and older) |
| `PERCH_STALL_SECONDS` | give up on a download that has all but stopped for that long (default 30), and try again |
| `PERCH_REPO` | install from a fork |
| `PERCH_RELEASES_API`, `PERCH_DOWNLOAD_BASE` | a mirror, or a stand-in release server in a test |

Would rather not install anything? [One `docker run`](docker.md) is the same Perch in a container.

### What the binary needs

| | |
|---|---|
| macOS | Apple silicon or Intel. In a terminal under Rosetta you get the Apple silicon one |
| Linux | x64 or arm64, with glibc: not Alpine, nor anything else on musl |
| Windows | Windows 10 1809 or later, x64 |
| An x64 processor | with AVX2: most since 2013 have it, and some virtual machines hide it |

On a machine without one of these the installer says that the binary does not run here, and installs
nothing. [The container image](docker.md) needs neither glibc nor AVX2.

## What is checked before anything is written

Nothing is installed that the release did not vouch for. The installers and `perch upgrade` do the
same two checks, in the same order:

1. **The checksum.** Every release publishes `SHA256SUMS` alongside the binaries. The downloaded
   file must match the line for its name, or the installer stops and writes nothing.
2. **The signature over those checksums.** The release workflow signs `SHA256SUMS` with cosign
   (keyless, Sigstore), publishing `SHA256SUMS.sig` and `SHA256SUMS.pem`. When cosign is on the
   machine, the signature is verified and must name *this repository's release workflow*, through
   GitHub's OIDC issuer — a signature by anybody else fails the install, and so does one that is
   missing or cannot be downloaded: whoever can change a file can leave its signature out.
   `PERCH_ALLOW_UNSIGNED=1` (`perch upgrade --allow-unsigned`) is for a release from before they were
   signed, v0.2.0 and older.

Then the new binary is run once, where it is going to be: it has to start on this machine and say that it
is the version it was published as. Only after that does it take the place of a `perch` that is already
there, by a rename. A full disk, a connection that is cut, or Ctrl-C leaves you with the one you had.

A download that is cut, a server that is busy, or one that sends nothing for thirty seconds is tried
again, four times in all.

Without cosign installed the checksum still holds and the installer says so rather than pretending.
`PERCH_REQUIRE_SIGNATURE=1` (or `perch upgrade --require-signature`) turns that into a refusal, which
is the right setting for a machine that matters.

By hand, the same check:

```sh
cosign verify-blob SHA256SUMS \
  --signature SHA256SUMS.sig --certificate SHA256SUMS.pem \
  --certificate-identity-regexp '^https://github\.com/12burb/perch/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum -c SHA256SUMS --ignore-missing
```

`SHA256SUMS` covers every other file of the release too, the [desktop apps](desktop.md) among them, and
`sbom-perch-<version>.spdx.json`, an SPDX bill of materials for the source tree the binaries were built
from (task 4.9). All of it is under the same signature, so a tampered SBOM fails the same check. The images carry their own, as cosign
attestations — see [what a release says about itself](security.md).

## Package managers

Every release publishes the manifests for these, generated from that release's own checksums by
`scripts/packaging.ts`, so none of them can drift from what was actually built. **Publishing a
manifest to a registry is a separate step, and not all of them are done** — this table says which
you can run today rather than which have a manifest. The two that need no registry, nix and
Homebrew, read their manifest straight out of this repository (`flake.nix` and `Formula/perch.rb`),
and the release workflow refreshes both on the default branch so they always name the newest
release:

| | Works today? | |
|---|---|---|
| **nix** | **yes** | `nix run github:12burb/perch` — or `nix profile install github:12burb/perch` |
| **Homebrew** | **yes**, with the tap spelled out | `brew tap 12burb/perch https://github.com/12burb/perch` then `brew install 12burb/perch/perch`. The formula lives in this repository, so the tap needs its URL; the one-word `brew install 12burb/perch/perch` will only work once there is a `12burb/homebrew-perch` repository |
| **winget** | not yet | the release builds the manifests; they have not been submitted to `microsoft/winget-pkgs`, so `winget install Perch.Perch` finds nothing |
| **AUR** | not yet | the release builds a `PKGBUILD`; no package has been pushed to the AUR, so `yay -S perch-bin` finds nothing |
| **npm** | not yet | the release can publish `perch-dev` and `perch-bot-sdk`, but only when the repository has an `NPM_TOKEN` and the variable `NPM_PUBLISH=on` (they need [Bun](https://bun.sh) on the machine); until then `npx perch-dev@latest` is a 404 |

The docs you are reading are published the same way: [`docs.yml`](../.github/workflows/docs.yml)
puts them on GitHub Pages once the repository has Pages turned on (see
[the CI notes](ci.md#the-docs-site-docsyml)); until then they live in `docs/` and in each release's
`docs-site-<version>.tar.gz`.

Until those land, the two ways in that are proved on every push are the
[one-liners](#the-one-liners) above and [`docker compose up`](deploy.md) — both of them measured
against the [launch bar](launch.md). If you want one of the others, the manifest is already on the
release page and the [issue tracker](https://github.com/12burb/perch/issues) is the place to say so.

## Checking what you have

```sh
perch --version   # the version this binary was built as
perch doctor      # Bun, the data directory, the database, the port, the web app, git and docker
```

Perch takes its settings from flags and from the environment, never from the folder it is started
in: a `.env` or a `bunfig.toml` there is the project's, and neither is read. To start Perch with a
file of settings of your own, load it in the shell (`set -a; . ./perch.env; set +a; perch dev`). Up to
v0.4.0 a `.env` there was read, so `perch dev`, `doctor`, `backup` and the others that go by those
settings say when it names a `PERCH_*` one that they were not given. A data directory that seems to have
come up empty is usually that: the old one is still where the file says.

`perch doctor` is the first thing to run when something is wrong: it says what it found and what to
do about it, and it never needs an instance to be running. When one is (`perch dev`, the desktop app),
the database check says which process holds the data directory and leaves the database alone rather
than opening it a second time. Where there is none yet it tries one in memory, and makes none on the disk.

When something stops Perch from starting, it says what in one line: a port another program has (`perch
dev --port 3001`), a setting that cannot be read, a data directory another Perch holds.

## Upgrading

Coming from 0.4? [What to do for 0.5](upgrading.md) is a page of its own.

`perch upgrade` replaces a downloaded `perch` binary and nothing else: run from the npm package
(`npx perch-dev`) or from a checkout it refuses, since the running program there is Bun, and says
how to upgrade that install instead. In [the one-container image](docker.md#back-up-and-upgrade) it
says to pull a newer one.

```sh
perch upgrade            # replace this binary with the newest release
perch upgrade --check    # say what the newest release is and stop
perch upgrade --force    # reinstall the version already here, or go back from a pre-release
perch upgrade --require-signature
perch upgrade --allow-unsigned   # with cosign installed, take a release that published no signature
```

`perch upgrade` replaces **the binary that is running it**, in place, by the same rules as the
installers: the new one is written beside it, checked, run once, and then renamed over it, so a failed
upgrade leaves a working Perch. On Windows, where a running executable cannot be replaced but can be
renamed, the running one is moved to `perch.exe.old` first, and goes back if the last step fails. A
pre-release newer than the newest release is left alone unless you pass `--force`.

An upgrade never touches `~/.perch`, so your data, projects and workspaces survive it. The first start
after one can move the database there on to a newer schema, and an older Perch then refuses to open it,
with nothing changed (0.4 and before do not notice, so do not open it with one of those). The [desktop app](desktop.md) uses the same directory and is updated separately, so
update both. Stop
`perch dev` first if it is running, the same as you would for any other program you are replacing.

Installed through a package manager? Upgrade through it instead — `brew upgrade perch`,
`winget upgrade Perch.Perch` — so its own record of what is installed stays true.

## Uninstalling

Delete the binary (`rm "$(command -v perch)"`) and, if you want the data gone too, `~/.perch`. Perch
writes nothing else: no services, no launch agents, no registry keys beyond the PATH entry
`install.ps1` adds on Windows.

## Team mode

The one-liners install laptop mode. For a team on a server, see [`deploy.md`](deploy.md): `perch
init` writes a `docker-compose.yml`, a `Caddyfile` and an `.env`, and the images are signed the same
way ([`ci.md`](ci.md)).

## Mail

Invites and password resets are mailed when `PERCH_SMTP_URL` is set (`smtp://user:pass@host:587`,
or `smtps://` on 465), from `PERCH_SMTP_FROM` or `Perch <no-reply@<your host>>`. Without it,
nothing is sent: the inviter gets the invite link to pass on by hand, and a password reset cannot be
delivered, which the "Forgot your password?" page says. The links carry tokens, so they are never written to the log, with or without mail
([`deploy.md`](deploy.md#mail-proxies-and-host-names)).

A laptop instance answers only to `localhost`, IP addresses, `PERCH_PUBLIC_URL`'s host and the names
in `PERCH_ALLOWED_HOSTS`; reaching it by another name (a `.local` mDNS name, say) needs that name
listed there.
