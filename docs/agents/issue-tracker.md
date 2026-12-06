# Issue tracker: GitHub

Issues and specs live in `imagebuilder1837/pi-browser-agent`. Use `gh` from the repo root.

- Publish a ticket: `gh issue create --title "..." --body "..."`.
- Fetch a ticket: `gh issue view <number> --json number,title,body,labels,comments`.
- Find tickets: `gh issue list --state open`, with `--label` when filtering by triage role.
- Update triage: use `gh issue edit` with `--add-label` or `--remove-label`.
- Close a ticket: post the reason with `gh issue comment`, then run `gh issue close`.
- Link parent/child tickets and blockers with GitHub's native sub-issues and issue dependencies. A ticket is unblocked when all its blockers are closed.

## Pull requests as a triage surface

**PRs as a request surface: no.**
