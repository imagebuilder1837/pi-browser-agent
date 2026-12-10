## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues. For issue operations, see `docs/agents/issue-tracker.md`.

### Domain docs

This repo uses a single-context layout. Before exploring the domain, see `docs/agents/domain.md`.

## Documentation

Read and maintain relevant documentation as its knowledge is used or changed. Create files when actual knowledge exists:

- `README.md`: user-facing entry point.
- `docs/user/`: extended user documentation beyond `README.md`.
- `docs/product.md`: product positioning, mental model, design principles, and explicit non-goals.
- `docs/architecture.md`: overall architecture, module responsibilities, code entry points, and key runtime flows.
- `docs/development.md`: environment setup, build, debug, and verification guide (omit pinned dependency versions).
- `docs/external/`: reusable investigated facts about external systems.

## Work Records

Change-specific decision records and multi-session execution progress live on the project's issue tracker. Modify it only when explicitly requested by the user or within an authorized skill workflow.
