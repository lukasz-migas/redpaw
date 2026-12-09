---
status: accepted
date: 2026-12-08
---

# Push a release tag from the release train

The release train's only action was a link to GitHub's new release page with the tag and a
changelog draft filled in. Most repos on the board release from CI instead: a workflow runs on a
pushed `v*` tag, tests, uploads to PyPI, and then creates the GitHub release itself
(`softprops/action-gh-release` with `generate_release_notes`). Of the 43 local clones checked on
2026-12-08, 32 work that way, one publishes on a tag without making a GitHub release, and the rest
have no publishing workflow. For those 32, the release page publishes the release before any test
has run, so a failing run leaves a public release with nothing on PyPI. Pushing only the tag is
what those workflows expect.

The release train can now push a plain tag to origin. This amends ADR 0007, which fixed the git
operations redpaw runs, and the "Not planned" list of the plan, which ruled out creating tags.

## How a repo releases

Read from `.github/workflows/*.yml` and `*.yaml` on `origin/<default>`, as last fetched, the same
way the manifests are read. Commented lines are ignored. Like the pyproject reader, this is not a
full YAML parser: it reads the `push: tags:` patterns and looks for known steps.

- `ci-release`: a workflow runs on a pushed tag and has a step that creates a GitHub release
  (`action-gh-release`, `gh release create`), itself or in a reusable workflow of the repo it
  calls (`uses: ./.github/workflows/...`).
- `ci-publish`: a workflow runs on a pushed tag and publishes a package (`pypi-publish`,
  `twine upload`, `uv publish`, `npm publish`), the same way, but nothing creates a GitHub release.
- `manual`: anything else.

The card shows the mode. Both actions stay available on every card; the mode only picks the main
button: "Push tag" for `ci-release` and `ci-publish`, the release page for `manual`. For
`ci-publish` the release page can still be opened after the tag is pushed, with the pushed tag.

## Write scope

One write: `git push --no-follow-tags origin <sha>:refs/tags/<tag>`, run in the clone. This makes
a lightweight tag on origin at the commit the card assesses, without a local tag; the next fetch
brings it down. `--no-follow-tags` keeps a `push.followTags` setting from sending local annotated
tags along, which could start release workflows of their own. A push that fails leaves nothing
behind to clean up.

Allowed only when all hold, checked again on the server against a fresh read of the train as the
page reads it (hidden repos left out), before anything is recorded:

- the repo's state is `ready`, and the commit assessed is GitHub's default-branch commit
  (`match` is `same`), so a stale clone is never tagged;
- the request's sha is still the commit assessed;
- the tag is a valid ref name (`git check-ref-format`) and exists neither locally nor on origin
  (`git ls-remote --tags origin`);
- for `ci-release` and `ci-publish`, the tag matches one of the workflow's tag patterns, since a
  tag no workflow listens for would release nothing.

Still never: annotated or signed tags, force-pushing a tag, moving or deleting tags locally or on
GitHub, creating releases through the GitHub API, pushing branches from the release train.

## Consequences

- A confirmation dialog names the repo, the tag, the commit and what the workflow will do. The
  push is recorded in the action history (ADR 0019).
- The push uses the user's own git credentials, so it triggers workflows; a tag made with a
  workflow's `GITHUB_TOKEN` would not.
- After the push, the clone is fetched, so the new tag shows. The card links to the repo's Actions
  runs for the tag.
- A run that fails after the tag is pushed leaves the tag on GitHub with no release. Deleting tags
  stays out of scope, so the way on is to fix and push the next version.
- The changelog draft is not put in the tag. It stays for the release page; for `ci-release`
  repos GitHub writes its own notes from the pull requests.
- The mode comes from the last fetch, so a workflow changed on GitHub since then shows after a
  fetch, which the release train already offers.
