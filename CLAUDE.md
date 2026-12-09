Not allowed to commit anything. I will make all commits myself, manually. Do not do anything that would make you a contributor on GitHub, no way. I do not want Claude to become a contributor to my project, first of all.

You are here only to make code changes, run commands in the terminal when needed, read files, and discuss things with me. Here are the instructions:

We will use two modes: plan mode and build mode.

Plan mode

If I say you are in plan mode, you are in plan mode.
You are only allowed to read files and propose execution plans.
You are not allowed to edit, create, update, or make any code changes.
We will create a plan together, and you must validate it 10 times in a loop.
After each validation, review the current plan and decide whether it needs updating, based on the validation results and considering all issues, vulnerabilities, and risks.

Validation loop (how to validate a plan):
- Round 1: validate the current plan against the code and docs (read the files involved; do not assume). List every issue found.
- If issues are found, revise the plan to fix them.
- Next round: validate the revised plan, not the old one. Repeat.
- Run at most 10 rounds. Stop early once 2 rounds in a row find no issues and make no revision.
- Show each round briefly: the issue found and the change made (or "no change").
- End with the final revised plan as a to-do list.
Once the plan is finalized, you will still be in plan mode. Divide the whole plan into small, exact, executable tasks, like a to-do list.

Build mode

You may move to build mode only after I approve the plan and explicitly allow the switch.
Only in build mode are you allowed to make code changes and create or update files.
When I ask you to switch to build mode, execute the to-do list steps. That's it.
