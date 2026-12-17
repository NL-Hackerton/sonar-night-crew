Polish the morning report (src/report.mjs and its tests). Look at runs/dev/morning-report-2026-12-17-dev-drill-2.html: the narrative paragraph is raw Markdown inside HTML (literal `**` and backticks), and times are shown in UTC (`23:09:26Z`).

1. Render the reporter agent's narrative as safe HTML: a small Markdown subset (paragraphs, `**bold**`, `` `code` ``, links, bullet lists), with all other text HTML-escaped. No external dependency.
2. Show every time in the machine's local time zone with its abbreviation (for example `08:09 KST`), in both the Markdown and the HTML report, and the shift window as `08:26 – 14:56 KST (6 h 30 min)`.
3. Make the HTML a one-page dashboard that reads well in a screenshot at 1280×720: a header with the shift id and window, a verdict banner coloured by state (green all clear, amber needs you, red failures or crew errors), the summary counters as cards, then sections in this order: Needs you, Merged (with PR links and the SonarQube gate result of each PR), Skipped and why (grouped by reason with counts, not one row per issue), Failures and crew errors, Restarts, Main quality gate per target (status, commit SHA short, link to the SonarQube project), Cost and time. Inline CSS only, readable on a dark background, no external assets.
4. Keep the Markdown report in the same section order, grouping skips by reason with counts.

Run `npm test` until it passes. Commit with a short message. Do not push.
