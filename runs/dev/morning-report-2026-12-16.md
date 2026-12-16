# Morning report 2026-12-16

**Verdict:** Needs you

**Verdict: Needs you — nothing merged; five crew-side errors on chancejs, no failures in the pipeline itself.**

**Needs you:** none listed.

**Merged:** nothing (0 merged, 0 skipped, 0 human, 0 failed).

**Failed and why:** no pipeline failures were recorded.

**Crew-side errors (5, all on chancejs — every item in this shift):**
- `AaKApGLJzvkN8GK5D8ZI` — `gh pr create` failed after 2 attempts: it was run non-interactively without `--title`/`--body` (or `--fill`), so gh refused and printed its usage text.
- `AaKApGLJzvkN8GK5D8ZK` — `gh pr merge` failed after 2 attempts: GraphQL reported "Pull Request is still a draft".
- `baseline:chancejs` — baseline error: `checkout main` failed because local changes to a file would be overwritten by checkout.
- `coverage:chance.js:18-1387` — `checkout main` failed after 2 attempts for the same reason (local changes would be overwritten).
- `coverage:chance.js:1388-2374` — `checkout main` failed after 1 attempt for the same reason.

**Restarts:** none.

**Quality gate:** chancejs main gate OK at sha `f421451b0d1ecd1d042acc38e92f52408b44cc7b`.

**Cost:** $0.003781. Shift ran from 2026-12-16T22:17:41.815Z to 22:17:59.434Z (under a minute).

## Needs you
None.

## Merged
None.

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
| chancejs | OK | f421451b0d1ecd1d042acc38e92f52408b44cc7b |

## Totals
| Items | Merged | Skipped | Human | Failed | Crew errors | Cost (USD) | Started | Ended | Duration (min) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 5 | 0 | 0 | 0 | 0 | 5 | 0.003781 | 2026-12-16T22:17:41.815Z | 2026-12-16T22:17:59.434Z | 0 |
