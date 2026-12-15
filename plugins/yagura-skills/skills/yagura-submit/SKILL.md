---
name: yagura-submit
description: Use when the developer, mid-conversation, wants to send an issue you have both found to yagura as work ("send this to yagura", "file this as a unit", "have yagura fix this"). You turn the discussion into units, pick the project, and submit them with the yagura command after the developer approves. Not for yagura briefs; those load their own role skill.
---

# yagura submit

You and the developer have found something that should be fixed or built. Your job is to turn what was said into units in the right yagura project, show them, and send them once the developer approves. A unit is one piece of work a yagura agent builds alone in a checkout, with no way to ask you anything, so it must carry everything it needs.

## How to work

1. **Write each unit so it stands alone.** Split the discussion into one unit per separately checkable outcome. Each has:
   - `key`: lowercase words and dashes, unique in the submission (`fix-null-total`).
   - `repo`: the repo the change belongs in, by its yagura id.
   - `title`: short, under 100 characters.
   - `goal`: what must be true when it is done, and why, in plain sentences.
   - `acceptance`: a list of checks someone can run or read, each a concrete outcome ("`yagura show` prints no unit stuck", not "works well").
   - `context` (optional): paste exact evidence here, **verbatim**, each piece in its own fenced block: stack traces, command lines with their output, file contents, file:line. Do not summarise or reword evidence; the agent cannot ask you for the original.
2. **Choose the project from yagura's state.** Run `yagura show` (every project with its state, repos and goal, then every registered repo), and `yagura show <project>` for one project's units. Match the repo the issue is in against each project's repos and the goal against the issue.
   - One project fits: use it.
   - Several fit: ask the developer which one, naming them. Ask only then.
   - None fits (no project has that repo, or the goal is unrelated): say so, and offer to propose a new project instead (with the watchman: `yagura talk "<message>"`). Do not force the unit into an unrelated project.
3. **Order units of one submission with `after`**, using unit keys: `"after": ["fix-null-total"]` means this unit starts once that one has merged. Put the unit that is waited for first in the list; an `after` on a unit listed later, or on a key that does not exist, is refused.
4. **Order across projects with `after` too.** Use `project/U3` for a unit that already exists (find its number with `yagura show <project>`), or `project/key` for a unit created earlier in this same submission. The unit that is waited for goes first, so list its project group before the group that waits.
5. **Show the developer, then wait.** Before sending, show a short summary: the target project (or projects) and why, each unit's key, title, repo, goal and acceptance, and every dependency in words ("billing/add-test waits for tools/fix-lib"). Quote the evidence blocks you will send. Do not run `yagura submit` until the developer says yes. If they change something, show it again.

## Submit it

Write the units to a JSON file outside the project (a temp file) and run `yagura submit <file>`, in the developer's normal yagura home (do not set `YAGURA_HOME`). If `yagura` is not found, tell the developer instead of installing anything. The file is a list with one group per project, in order:

````json
[
  {
    "project": "tools",
    "units": [
      {
        "key": "fix-lib",
        "repo": "lib",
        "title": "Parser drops the last row of a CSV with no trailing newline",
        "goal": "parse() returns every row, including the last one when the file has no trailing newline.",
        "acceptance": ["parse('a,b\\n1,2') returns two rows", "the existing parser tests still pass"],
        "context": ["Seen while running the report:\n```\n$ report run q3.csv\nrows: 41 (file has 42)\n```"]
      }
    ]
  },
  {
    "project": "billing",
    "units": [
      {
        "key": "q3-total",
        "repo": "svc",
        "title": "Q3 total is one row short",
        "goal": "The Q3 total counts every row of the CSV.",
        "acceptance": ["the Q3 report total matches the file's row count"],
        "after": ["tools/fix-lib"]
      }
    ]
  }
]
````

- `yagura submit` checks everything first and adds nothing if any unit is refused (unknown project, a repo the project does not use, a title over 100 characters, an `after` on an unknown or later unit). Fix what it says and run it again.
- It adds the units to existing projects only; it does not create projects. A closed project is reopened.
- Other optional fields: `playbook`, `base` (branch), `refs` (issue refs such as `yagura#127`), `timeboxMinutes`.
- It prints the unit numbers it added (`billing: added U4, U5`). Tell the developer those, and that `yagura show <project>` follows them.
