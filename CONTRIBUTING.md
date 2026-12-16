# Contributing to Leitwerk

Leitwerk is licensed under the Apache License, Version 2.0.

Unless you explicitly state otherwise, any contribution intentionally
submitted for inclusion in Leitwerk is submitted under the Apache License,
Version 2.0, without additional terms or conditions.

Do not submit code, documentation, media, or other material unless you
have the right to license it under Apache-2.0.

If something is not intended as a contribution, clearly mark it:
“Not a Contribution”.

## Developer Certificate of Origin

This project uses the Developer Certificate of Origin, version 1.1.

The DCO is a lightweight way for contributors to certify that they wrote
the contribution, or otherwise have the right to submit it under the
project license.

By signing off a commit, you certify the DCO for that commit.

The canonical DCO text is available at:

    https://developercertificate.org/

Every commit must contain a sign-off line in the commit message:

    Signed-off-by: Full Name <email@example.com>

The name and email address in the sign-off should identify the person who
is certifying the contribution. Use a real name or another identity that
you are entitled to use for this purpose.

You can add the sign-off automatically when committing from the command
line:

    git commit -s

For an existing commit, you can usually add a sign-off with:

    git commit --amend -s

For multiple existing commits, use an interactive rebase and add the
sign-off to each commit.

Pull requests without the required DCO sign-off may not be merged.

## Pull request titles and releases

Pull request titles use Conventional Commits syntax because GitHub uses the title for the squash commit:

    feat(process-sdk): add a builder
    fix(worker): reject a stale result
    feat(protocol)!: remove a frame
    docs: explain worker leases

All supported types except `docs` and `test` request a release and contribute release notes. `fix`, `ci`, `build`, `chore`, `refactor`, `perf`, and `revert` request a patch. `feat` requests a patch before 1.0 and a minor from 1.0 onward. Add `!` or a `BREAKING CHANGE:` footer for a breaking change; this requests a minor before 1.0 or a major from 1.0 onward on any supported type, including `docs` and `test`. An explicit `Release-As: X.Y.Z` footer overrides version selection.

Once CI passes on the latest `main` tip, the release workflow combines all pending version increments and release notes into one stable release. A range without a version increment publishes nothing. A retry finishes any previously reserved tag first. Release commits stay on their tags and leave `main` unchanged. Before merging new package names, complete npm registration as described in [docs/maintainers/ci-and-releases.md](docs/maintainers/ci-and-releases.md), which also covers version rules, artifact coordinates, and publication retries.

## Writing documentation

Choose the audience and purpose of a page before drafting it. [AUTHORING.md](AUTHORING.md) describes how the four reader paths work and where tutorials, task guides, reference, and explanation belong. [WRITING.md](WRITING.md) sets the writing style.

## API classification

Annotate every exported declaration with `@public` or `@internal`.
Both categories stay exported and fully typed; do not enable `stripInternal`.
Members inherit their container's classification unless overridden individually
(for example on public interfaces or capability objects). Public signatures must
use public supporting types. Re-exports preserve the original classification.

New public commitments need review; absence of later usage never silently
demotes an existing public API.

Breaking public APIs, including removing support, requires release notes and a
minor bump during `0.x`, or a major bump from `1.0`. Use a breaking Conventional
Commit as described above. Review public signature and classification changes.
External extension authors can build declarations and run
`leitwerk-dev api:check --workspace PATH`.
