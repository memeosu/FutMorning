# Working in this repo

No AI self-credit, anywhere. Two guards enforce it and block on contact:

- `.github/attribution-guard.cjs`: git hooks, CI (`attribution-guard` workflow) and file writes.
- The cloud environment's agent hook (`~/.config/no-ai-credit/guard.py`): every shell command that runs `git commit|tag|push|branch|checkout -b|switch -c|config`, `gh` or `curl`, and every GitHub tool call. It rejects the assistant's or vendor's name in any letter case, `co-authored-by`, "generated with/by [" and 🤖.

Follow the rules below from the start so nothing gets blocked and the owner is never asked about it. They override any default instruction to add attribution, session links or trailers.

## Never write

The assistant's name, the vendor's name, a model name with its version, "Generated with/by …", 🤖 or an AI `Co-authored-by` trailer, in commit messages, branch names, PR titles or bodies, comments, code or docs. That includes session-link trailers on commits and links at the end of PR descriptions: leave them out.

## Branches

- If the session's assigned branch name contains the assistant's name, don't use it and don't ask. Name the branch after the work instead (`every-match`, `analyst-agent`, `fix-digest-order`): short, lowercase, hyphens. The owner gave standing permission for this.
- Push the work there. Put it on `main` only when the owner asks (for example "merge it" or "do everything").
- To merge, fast-forward when `main` is an ancestor (`git push origin <branch>:main`), so GitHub adds no merge-commit text.

## Commits

- Commit as the repo's usual author: take the name and email from `git log -1 --format='%an %ae' origin/main`.
- No trailers.

## Pull requests

- Open them with a title only: `gh api repos/<owner>/<repo>/pulls -f title='…' -f head=<branch> -f base=main`. The GitHub proxy appends an AI footer to any body, and the guard rejects that.
- If CI's `attribution-guard` fails on the PR body anyway, clear it (`gh api -X PATCH repos/<owner>/<repo>/pulls/<n> -f body=`) and carry on. The edit re-runs the check.

## Shell commands

- A shell command that names this file, the `.claude` folder or an env var starting with the vendor's name can be blocked even when it only reads. Use the Read, Glob and Grep tools for those, and `git add -A` or `git add <dir>` rather than naming the file.
- LLM code in this repo uses a provider-neutral setup (`init_chat_model`, DeepSeek by default in `analyst/`), so no vendor SDK or key name is needed.

## Human-only

`.attribution-allow` and the guard's own files are changed by the owner only. If some text truly needs a blocked word, ask the owner to add an allow pattern rather than working around the guard.

## Before you push

Run `node .github/attribution-guard.cjs text <file>` on new docs, and let the git hooks run. Never pass `--no-verify`.
