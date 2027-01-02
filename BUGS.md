# Bugs put back

If a bug this repository once fixed came back in today's code, would CI go red? This page answers by trying: undo the fix, leave the tests alone, run what CI runs. Measured on the code of 2026-12-29 (`e2fbea7c83`).

| | Bugs | Before | After |
|---|---|---|---|
| **Working set**: CI goes red | 234 | 211 (90.2 %) | 216 (92.3 %) |
| ... through a check that did not come with the bug's own fix | 234 | 110 (47.0 %) | 123 (52.6 %) |
| **Holdout**, sealed before any check was written: CI goes red | 60 | 55 (91.7 %) | 55 (91.7 %) |
| ... through a check that did not come with the bug's own fix | 60 | 8 (13.3 %) | 8 (13.3 %) |

How to read it:

- **The first row was at 90 % from the start**, because 3,062 of 3,478 fixes here came with a test of their own. That test proves that the same bug cannot come back. It says little about the next one.
- **The second row counts protection the fix did not bring itself.** A test case, table, helper, mock or allow list that the fix's own commit wrote or changed does not count. Nor does a test that is red only because the undo also took lines a later change wrote, or because another test in its file failed first: such a test was run alone, on the bug's own lines. The sealed bugs could not be asked that again, so their 8 is less exact.
- **The new checks add nothing to the holdout.** The 13 bugs added to the second row belong to the groups the checks were written for, so they show that the checks work, not that they reach further. The holdout is the test of that, and it did not move.
- **They do reach further, but not far.** Of 2,479 older fixes that no check was written from, they would have caught ten ([below](#do-the-new-checks-reach-further)). A holdout of 60 is too small to show that. On today's code three of them found four live bugs ([below](#live-bugs-found)).
- **Left out of all four rows:** a bug that goes red only because the undo left the fix's own new helper lying unused, which the rule `unwired-export` reports. Counting those would add four to the working set (220, 94.0 %) and make the last row 18: ten sealed bugs go red that way too, all of them caught by their own tests anyway.

## How it was measured

- **Found:** 3,483 fixes, reverts and regressions in the git history from 2026-02-18 to 2026-12-29, and 145 issues marked as bugs. There are no postmortems. 3,478 of the fixes change source code.
- **Sampled:** 300 of them at random (seed 20261230). The newest 60 were sealed by a separate agent, which made their undos, scored them twice and reported counts only.
- **Replayable:** 234 of the other 240, and all 60 sealed ones. Six were dropped: for two the code is gone, two only repaired stored data, and two changed nothing in how the product behaves.
- **What counts as red:** a unit or database test, a guard, lint or the type check, confirmed with that one bug in place and nothing else. The check has to get its answer and find it wrong: a timeout, a file that does not load, or a test that stops at a name the undo took away does not count. Neither do the build, the nightly simulation, and checks that a generated file is up to date.
- 50 of the 240 are from 2026-10-04 to 2026-11-19, weeks that reached this repository as a single commit. They are in the numbers. Their undos are not in the repository, so the nightly replay covers the other 185. It checks 174 of them: 171 that are caught, and three that go red only through a helper left behind.

## What was added

Seven rules read the whole tree in one pass (`scripts/checks/tree-rules/`, part of `npm run check:guards`):

| Rule | What can no longer ship | Bugs it catches |
|---|---|---|
| `unwired-export` | A rule, helper or component that is written and tested, and that nothing in the app uses | B059, B185, B226 and one more |
| `half-read-row` | A database row read with some of its columns and passed on as a whole one | B080 |
| `computed-import` | A module loaded by a name only the running app knows, so the build leaves it out | B009 |
| `link-token-on-load` | A page that uses up a one-time link as soon as it is opened, as mail scanners do | B026 |
| `download-in-new-tab` | A file download opened in a new tab, where some browsers lose it | B196 |
| `workflow-cancels-main` | A workflow on main that the next push cuts off half way | B173 |
| `front-matter-text` | A line of a skill or command header that YAML does not read as text | B186 |

Three more, where the rest of their kind already live:

| Check | What can no longer ship | Bugs it catches |
|---|---|---|
| `tests/pg/catalog-rules.pg.test.ts` | A table whose references can cross companies, whose stored secrets a session can read or write, or whose files are open by mistake; asked of every table | B203, B223, B237 and one more |
| `src/app/__tests__/stylesheet-compiles.test.ts` | A stylesheet that does not compile | B092 |
| `src/app/.well-known/__tests__/oauth-documents-and-endpoints.test.ts` | Sign-in documents that promise something the endpoints refuse, or the reverse | B225 |

What main already held when a rule was added is listed (`scripts/checks/tree-rules-baseline.json`, `tests/pg/keys-without-company.json`), and the lists can only shrink.

Three more rules were written and dropped. One, for a setting that a second screen reads in its own way, and one, for a translated text that no screen shows, caught no bug. The third asked every import to stop when the person switches company half way. It caught B208, but its three findings on main were all wrong: only customers and suppliers are written for the company the session is in, so an import of articles or employees can go on.

## What still ships green

18 bugs of the working set. None of them breaks a rule that could be written down without copying today's answer:

| Group | Bugs | Why nothing catches it |
|---|---|---|
| Looks | 5 | One element on top of another, a button below the window, labels on every row that say nothing. Every element is correct by itself. Needs a browser in CI that lays out the pages. |
| Never there before | 4 | The fix added what had always been missing: a warning, a name, a link. Nothing is broken without it. These are the four that go red only through the helper left behind. |
| True words, wrong place | 3 | The sentence is correct, but it points to the wrong page, goes to someone who has just answered it, or leaves out a step in another company's product. |
| A value that may be left out, and was | 2 | The same blank is right on other screens. |
| Order | 2 | Both orders give the same answer in a test. Only the outside service, or a person clicking through, sees the difference. |
| A decision per feature | 1 | Which screens ask whether the company has paid. A list of them would be a copy of the code. |
| The bundler | 1 | Two pieces of a large library got the same name. It shows only in a full build with every extension, which CI does not run. |

The five sealed bugs that nothing catches were never opened, so they are not described here.

Eight stricter compiler flags and 67 more lint rules were tried on the 185 bugs of the replay. None catches a bug that is missed today. Those that catch one that is caught already would first need changes in hundreds of files, such as `exactOptionalPropertyTypes`: two bugs, 4,700 places.

## Do the new checks reach further?

The holdout says no, but 60 bugs are too few to show something rare. So the checks were also asked about every fix from before 2026-12-13 that is not in the sample: 2,479 of them. The seven rules read the code just before and just after each fix. The database rules were asked after each of the 1,971 migrations of that time. The fixes since then are from the weeks of the sealed bugs, and were left alone.

In 60 of the 2,479, a finding went away with the fix. Read one by one, ten of those findings were the bug itself:

| Check | Fixes | Such as |
|---|---|---|
| `unwired-export` | 6 | #2033: reminders could be set up on a screen, while nothing sent them. #2679: a bank account could be switched off by a function that no screen reached. |
| `tests/pg/catalog-rules.pg.test.ts` | 3 | #4938, #4952 and #4956: salary rows, vouchers and documents could name a record of another company. |
| `download-in-new-tab` | 1 | #4717: the minutes of a meeting opened in a tab that closed itself. |

The three database fixes were merged within three hours of B237, which their rule was written from, and belong to the same clean-up. They say less than the other seven.

In the other 50 the fix only happened to touch what the finding was about, mostly by starting to use a helper that lay unused. So the same checks catch 14 of the 234 bugs they were written beside, and 10 of 2,479 others. The mistakes they stop are real and come back, but they are rare. What stops most bugs here is still the test that comes with each fix.

## Live bugs found

Four, each on code that the rule was not written from. All are fixed on main, each by a pull request of its own:

| What was wrong | Found by | Fix |
|---|---|---|
| The check before the year-end close said that the year was ready, when a currency revaluation booked on its own was going to stop it | `unwired-export` | #6311 |
| The assistant proposed how to book a bank row from only some of its columns | `half-read-row` | #6312 |
| The preview of a send said that an invoice could go out, and the approval then refused it | `half-read-row` | #6314 |
| Six command hints of the Claude plugin were lists, not texts | `front-matter-text` | #6315 |

The rules pointed at three more places. The event sent for each invoice of a bulk held only some of the invoice, and the first setup did not show what an import had to say: main has put both right (#6381, #6346). A text about a SIE file that covers part of a year was shown by nothing, and was taken out (#6452). And while the year-end check was being repaired, an older bug came up beside it: a currency revaluation that had been corrected counted twice when the year was closed (#6356, fixed by #6358).

## False alarms

The new checks were run on each of the last 100 commits merged before the measurement. They would have stopped one, for an export that only its own test uses (`fetchIssueBookedOre`). The finding is correct, but it is not a bug anyone would notice. In the 273 commits merged since, they would have stopped two good changes: one more of the same kind (`oreBesideAmount`), and a bank row read in part and passed on as a whole one (`payment-facts.ts`), where every column that is used further on had been read. They would also have stopped a helper that only tests call, so `unwired-export` now reads the comment that says so. The database rules were asked about the 17 of the first 100 commits that hold a migration, and stopped none. The rule about imports was wrong on code that already was on main, which is why it is gone.

Two rules, `half-read-row` and `link-token-on-load`, were made to follow more ways of writing the same mistake after the holdout was scored for the last time, and `unwired-export` was made to leave the helpers of tests. That changes none of the rows above, and the runs in this section were made again with them.

## CI time

| | Before | After |
|---|---|---|
| All jobs of one run, added up | 47.1 to 51.5 min | 50.6 and 51.6 min |
| From start to finish | 16.2 to 17.5 min | 17.4 and 17.6 min |
| The guard step | 76 to 125 s, 100 on average | 70 and 64 s |

No slower than before. Six other pull requests took 48.2 to 49.9 minutes in the same hours, and what differs is `tool-pg`, which nothing here touches and which alone varies from 14 to 17 minutes. Without it the last run took 34.1 minutes, against 33.3 to 34.8 for the others. The time from start to finish is that of `tool-pg` too. CI has grown for everyone since: on 2027-01-02 a run with the new checks took 57.0 minutes, and 19 other pull requests of that day and the day before 52.8 to 65.7. The new rules are paid for by the one-definition rules, which now run on threads of their own.

## Keeping it true

The nightly job **Bug replay** (`.github/workflows/nightly.yml`) puts the 174 bugs back one at a time and runs the check recorded for each. There are four answers:

- **Caught:** the check found something wrong, and is green without the bug.
- **No longer caught:** it stayed green. One of these fails the job.
- **Unclear:** it is red without having asked: a timeout, a file that does not load, a database that is not there. More than two in a part fail the job.
- **Out of date:** the code has moved. The undo no longer applies, or it uses a name that is gone, or removes one that others still take. More than a quarter of a part fail the job, and until then each is a warning on the run.

It takes about 8 minutes, and all 174 held on the day it was added.

- `scripts/replay/bugs.json` lists the bugs: what broke, the fix, and the check that catches it.
- `scripts/replay/bugs/<id>.patch` puts the bug back, cut down to the lines its check needs, so that what later changes wrote around it stays. The first row above was measured with the whole undos. A bug in a database function comes back as an edit of the function as it is that night (`put-back.sql`), so what main changes elsewhere in it stays.
- **Upkeep:** an undo stops fitting when its lines are rewritten. Judged by the history, that is one in fourteen after a week, one in seven after two, one in five after three and a quarter after five, which is when the job fails. So go through the list it prints about once a month: port them by hand, or drop a bug whose code is gone.
- `node scripts/replay/replay.mjs --refresh` writes the undos again against today's lines, where git can still place them.
- `node scripts/replay/replay.mjs --search --only <id>` says what catches a bug now. Read the message before recording it: an undo that calls a method that is gone also makes a route answer 500, and its test is then red for the wrong reason.
