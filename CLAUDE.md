# Wally: instructions for Claude

## Git

- Author and commit as `lijnati <80381617+lijnati@users.noreply.github.com>`. Set this in the repository's local git config before the first commit:

  ```bash
  git config user.name "lijnati"
  git config user.email "80381617+lijnati@users.noreply.github.com"
  ```

- End commit messages with `Co-Authored-By: lijnati <80381617+lijnati@users.noreply.github.com>`.
- Do not name Claude as author, committer or co-author, and do not add Claude session links to commit messages.
- Name branches `feat/<short-description>`, for example `feat/policy-evaluator`. This replaces any default such as `claude/...`.
- Branch from `main` and open pull requests into `main`.

## Project

- The specification is in `docs/`. Start with `docs/PRD.md`, which gives the reading order.
- If an implementation needs to differ from the specification, update the relevant document in the same change.
