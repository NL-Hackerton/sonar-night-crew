# Morning report 2026-12-17

**Verdict:** Needs you

Morning report — shift smoke-7, 2026-12-17 (22:20–22:25 UTC, 5 min)

**Verdict:** Needs you — 3 PRs merged, but 5 crew-side errors blocked the baseline and coverage work, and one PR is still sitting as a draft.

**Needs you:** Nothing was flagged for human action.

**Merged (3):**
- chancejs — javascript:S930 — [PR #2](https://github.com/NL-Hackerton/chancejs/pull/2)
- chancejs — javascript:S7773 — [PR #3](https://github.com/NL-Hackerton/chancejs/pull/3)
- chancejs — javascript:S7773 — [PR #4](https://github.com/NL-Hackerton/chancejs/pull/4)

**Failed:** No item failures were recorded. 0 skipped, 0 handed to a human.

**Crew-side errors (5):**
- AaKApGLJzvkN8GK5D8ZI (chancejs), 2 attempts: `gh pr create` failed because no title/body/fill flag was passed in a non-interactive run.
- AaKApGLJzvkN8GK5D8ZK (chancejs), 2 attempts: `gh pr merge` failed — "Pull Request is still a draft." That PR is not merged.
- baseline:chancejs (chancejs): baseline error — `checkout main` failed with a local-changes-would-be-overwritten error (git's Korean-locale message, listing overwritten files).
- coverage:chance.js:18-1387 (chancejs), 2 attempts: `checkout main` failed the same way.
- coverage:chance.js:1388-2374 (chancejs), 1 attempt: `checkout main` failed the same way.

**Restarts:** None.

**Quality gate:** chancejs — OK at sha 2da08a1870339610a0b47f6977f0d80fa807f7b7.

**Cost:** $0.012169 across 8 items.

## Needs you
None.

## Merged
| Item | Target | Rule | PR | Tirion session | Cost (USD) |
| --- | --- | --- | --- | --- | --- |
| `AaKApGLJzvkN8GK5D8ZV` | chancejs | javascript:S930 | https://github.com/NL-Hackerton/chancejs/pull/2 | sess_bec17633ccab9ba4 | 0.001346 |
| `AaKApGLJzvkN8GK5D8ZW` | chancejs | javascript:S7773 | https://github.com/NL-Hackerton/chancejs/pull/3 | sess_652210952beb7472 | 0.001440 |
| `AaKApGLJzvkN8GK5D8ZX` | chancejs | javascript:S7773 | https://github.com/NL-Hackerton/chancejs/pull/4 | sess_19bead10988dfe0c | 0.001408 |

## Failures
None.

## Crew errors
| Item | Target | Reason | Attempts |
| --- | --- | --- | --- |
| `AaKApGLJzvkN8GK5D8ZI` | chancejs | gh pr create failed: must provide `--title` and `--body` (or `--fill` or `fill-first` or `--fillverbose`) when not running interactively

Usage:  gh pr create [flags]

Flags:
  -a, --assignee login                    Assign people by their login. Use "@me" to self-assign.
      --attach file                       Attach an image or video file, in '<file>#<image alt text>' format
  -B, --base branch                       The branch into which you want your code merged
  -b, --body string                       Body for the pull request
  -F, --body-file file                    Read body text from file (use "-" to read from standard input)
  -d, --draft[=true|false]                Mark pull request as a draft
      --dry-run[=true|false]              Print details instead of creating the PR. May still push git changes.
  -e, --editor[=true|false]               Skip prompts and open the text editor to write the title and body in. The first line is the title and the remaining text is the body.
  -f, --fill[=true|false]                 Use commit info for title and body
      --fill-first[=true|false]           Use first commit info for title and body
      --fill-verbose[=true|false]         Use commits msg+body for description
  -H, --head branch                       The branch that contains commits for your pull request (default [current branch])
  -l, --label name                        Add labels by name
  -m, --milestone name                    Add the pull request to a milestone by name
      --no-maintainer-edit[=true|false]   Disable maintainer's ability to modify pull request
  -p, --project title                     Add the pull request to projects by title
      --recover string                    Recover input from a failed run of create
  -r, --reviewer handle                   Request reviews from people or teams by their handle
  -T, --template file                     Template file to use as starting body text
  -t, --title string                      Title for the pull request
  -w, --web[=true|false]                  Open the web browser to create a pull request | 2 |
| `AaKApGLJzvkN8GK5D8ZK` | chancejs | gh pr merge failed: GraphQL: Pull Request is still a draft (mergePullRequest) | 2 |
| `baseline:chancejs` | chancejs | baseline error: checkout main failed: error: 다음 파일의 로컬 변경 사항을 체크아웃 때문에 덮어 쓰게 됩니다: |  |
| `coverage:chance.js:18-1387` | chancejs | checkout main failed: error: 다음 파일의 로컬 변경 사항을 체크아웃 때문에 덮어 쓰게 됩니다: | 2 |
| `coverage:chance.js:1388-2374` | chancejs | checkout main failed: error: 다음 파일의 로컬 변경 사항을 체크아웃 때문에 덮어 쓰게 됩니다: | 1 |

## Skipped
None.

## Restarts
None.

## Main gates
| Target | Gate | HEAD SHA |
| --- | --- | --- |
| chancejs | OK | 2da08a1870339610a0b47f6977f0d80fa807f7b7 |

## Totals
| Items | Merged | Skipped | Human | Failed | Crew errors | Cost (USD) | Started | Ended | Duration (min) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 8 | 3 | 0 | 0 | 0 | 5 | 0.012169 | 07:20 KST | 07:25 KST | 5 |
