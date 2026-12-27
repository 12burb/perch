# Changesets

Every task PR adds a changeset (`bun run changeset`) describing the user-visible change. Changesets produce
the changelog and the version bumps when somebody runs `bun run version` and commits what it did, which has
to happen before a release: `.github/workflows/release.yml` publishes the version it is given and changes
none. (`changesets.yml`, run by hand, does the same in a pull request.) Private workspaces are versioned but
never tagged or published.
