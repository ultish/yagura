import type { RenderedBrief } from "./domain.js";
import { recordInstructions } from "./record-usage.js";
import { skillMethod } from "./skills.js";

// What a worker records when it finishes.
export const WORKER_REPORT = recordInstructions(
  ["handoff"],
  [
    "- `done` when the unit's goal is met and you have shown it; `stuck` when you cannot go on (say what stops you with --reason). Running it again replaces your handoff, so repeat everything you recorded before.",
    "- --did once per line of what you did. --evidence: what proves it, as run ids (`run:42`, from `yagura evidence run`), commits, and file:line. --decision: each choice the brief did not settle, what you deliberately did not do, and why. --note: assumptions and surprises. --follow-up: tasks worth doing next. --changelog: the unit's changelog category from its goal, one of added, changed, fixed, deprecated, removed, security, performance, other (yagura writes a `Changelog:` trailer from it when the developer turned that on; never write or edit CHANGELOG.md yourself).",
  ],
);

// What every agent is told about where a repo's code is and what it may touch, so a folder under the home is never mistaken for the repo.
export const REPO_ACCESS =
  "Edit code only in your own checkout. Read any other branch or history with `yagura git <repo> log|show|ls-tree|diff|grep|blame` (trunk is `origin/<default branch>`). origin.git under repos/<repo>/ is yagura's own bare clone: never edit it. The folders under projects/ hold briefs, handoffs, and logs, never code.";

// Said to an agent only when the branch is not the repo's default one, so a project without a target reads as before.
export function targetNote(repo: { id: string; defaultBranch: string }, branch: string): string[] {
  if (branch === repo.defaultBranch) return [];
  return [
    `In ${repo.id} the target branch is \`${branch}\`, not \`${repo.defaultBranch}\`: the work starts from it and lands on it. Read the code on \`origin/${branch}\`; where trunk or \`origin/<default branch>\` is said, for this repo it means \`origin/${branch}\`.`,
  ];
}

export function targetNotes(
  own: { repo: { id: string; defaultBranch: string }; branch: string } | null,
  repos: { id: string; defaultBranch: string; target: string | null }[],
): string[] {
  return [
    ...(own ? targetNote(own.repo, own.branch) : []),
    ...repos.flatMap((r) =>
      r.id === own?.repo.id || !r.target || r.target === r.defaultBranch
        ? []
        : [
            `In ${r.id} the target branch is \`${r.target}\`, not \`${r.defaultBranch}\`: this project's work there lands on it. Read ${r.id} on \`origin/${r.target}\` (\`yagura git ${r.id} show origin/${r.target}:<path>\`); where trunk or \`origin/<default branch>\` is said, for ${r.id} it means \`origin/${r.target}\`.`,
          ],
    ),
  ];
}

export const NOTE_OVERRIDE = "The developer wrote these to correct what they told yagura. They override the goal, acceptance and context where they conflict.";

// Every agent that works on a unit reads what the developer told it, verbatim, and is told it wins over the unit's own text.
export function developerNotesSection(notes: string[]): string {
  return notes.length ? `## THE DEVELOPER'S NOTES\n${NOTE_OVERRIDE}\n\n${notes.map((n) => `---\n${n}`).join("\n")}\n---\n\n` : "";
}

export class UnfillableBrief extends Error {
  constructor(readonly missing: string[]) {
    super(`brief cannot be spawned; missing: ${missing.join(", ")}`);
  }
}

export function missingBriefFields(brief: Pick<RenderedBrief, "goal" | "acceptance">): string[] {
  const missing: string[] = [];
  if (!brief.goal.trim()) missing.push("GOAL");
  if (brief.acceptance.length === 0) missing.push("ACCEPTANCE");
  return missing;
}

const bullet = (i: string) => (i.startsWith("```") ? `-\n${i}` : `- ${i}`);
const list = (items: string[], empty = "(none)") => (items.length ? items.map(bullet).join("\n") : empty);

export function renderBrief(b: RenderedBrief): string {
  const missing = missingBriefFields(b);
  if (missing.length) throw new UnfillableBrief(missing);
  const env = Object.entries(b.env).map(([k, v]) => `${k}=${v}${b.envNotes?.[k] ? ` (${b.envNotes[k]})` : ""}`);
  return `# yagura brief

You are running inside yagura. You cannot ask questions: everything you need is below. Work only in your checkout, commit to your branch, and prove the work with recorded runs. Then record your handoff as REPORT says.

## GOAL
${b.goal}

## REPO
- repo: ${b.repo.id}
- checkout: ${b.repo.worktree} (your working directory)
- branch: ${b.repo.branch}, which started at ${b.repo.baseSha}
- commit your work to this branch; you may push it (\`git push\`) whenever you like, never another branch, and never with force
- a judge with no part in your work decides whether the goal is met, from your change and from runs it makes itself
- ${REPO_ACCESS}

## CONTEXT
${list(b.context)}

${developerNotesSection(b.notes)}## READONLY
${list(b.readonly.map((r) => `${r.repoId} at ${r.path} @ ${r.sha}${r.version ? `, published as ${r.version}: pin exactly this version wherever this repo depends on ${r.repoId}` : ""}`))}

## ACCEPTANCE
${list(b.acceptance)}

${b.verify ? `## VERIFY\n${b.verify}\n\n` : ""}## ENVIRONMENT
${b.environment}
Commit before a recorded run: yagura runs it on your commit and gives you a run id to cite.

## ENV
${list(env)}

## TIMEBOX
${b.timeboxMinutes} minutes. If you cannot finish, commit what you have and hand off stuck with the reason.

## FORBIDDEN
${list(b.forbidden)}

## METHOD
${b.method}

## REPORT
${b.report}

## STANDING ORDERS
${b.standing.trim() || "(none)"}
`;
}

export interface PlanBrief {
  project: { id: string; goal: string; predicate: string; standing?: boolean };
  repos: { id: string; path: string; trunkSha: string; note?: string }[];
  status: string;
  others?: string[];
  playbooks: readonly string[];
  standing: string;
  timeboxMinutes: number;
  spec?: string | null;
  scaffoldSkills?: string[];
  references?: string[];
  guides?: { repo: string; skill: string; pages: { name: string; summary: string }[] }[];
}

export function renderPlanBrief(p: PlanBrief): string {
  return `# yagura plan brief

You are the planner for project ${p.project.id}. You never write code. You read the project's state and the code, then return a plan delta: the next units of work for other agents. yagura validates your delta and applies all of it or none of it.

## GOAL
${p.project.goal}

## DONE WHEN
${p.project.standing ? "Never: this is a standing project that the developer adds work to over time. Leave `done` unset. Plan only what the state, the spec, and the developer's notes call for; with nothing to plan, record an empty delta." : p.project.predicate}

## CODE (read-only checkouts at trunk, temporary)
${list(p.repos.map((r) => `${r.id}: ${r.path} @ ${r.trunkSha}${r.note ? `. ${r.note}` : ""}`))}
${REPO_ACCESS} You change no code.
${p.guides ? `\n## VERIFICATION GUIDES\nA repo's guide says how to prove its behaviour, one page per kind of check.\n${list(p.guides.length ? p.guides.flatMap((g) => (g.pages.length ? g.pages.map((pg) => `${g.repo}: page ${pg.name}: ${pg.summary}`) : [`${g.repo}: guide ${g.skill} has no pages yet`])) : p.repos.map((r) => `${r.id}: no guide yet`))}\n` : ""}${p.spec ? `\n## SPEC\nThe developer's living spec for this project, kept current by the watchman and the developer. Read it before planning; it outranks older assumptions.\n\n${p.spec.trim()}\n` : ""}
## CURRENT STATE (generated by yagura from its records)
${p.status}
${p.others?.length ? `\n## OTHER PROJECTS' UNITS\nName one in \`after\` as project/U3. \`yagura show <project> <unit#>\` says what it does.\n${list(p.others)}\n` : ""}
## HOW TO PLAN
- Only plan what the state calls for. Do not re-add work that is building, judging, ready, merged, or queued.
- Each unit is one worker session in one repo and ends as one pull request: small enough for about ${Math.round(p.timeboxMinutes)} minutes of focused work, complete enough to judge on its own. A unit says what must be true when it is done, never which files to touch.
- \`goal\` is one sentence. \`acceptance\` lines are outcomes a judge can check by running code ("\`greet('Jimmy')\` returns \`Hello, Jimmy\`"), one behaviour each.
- \`context\` is what the worker should know: why the unit exists now, decisions already made, pointers into the spec, and what other units will build, so a deliberate gap is not mistaken for a placeholder.
- \`after\` names units that must merge first: a key from this delta, an existing unit such as "U3", or another project's unit as "project/U3" when this unit needs that change merged (and, for a library, its test build) first. Before you record the plan, check that the units fit together: what one unit's acceptance needs is what another produces (a library change and the app that uses it agree on what the function returns).
- Name the guide page that proves each acceptance line: write the line as \`{ "outcome": "…", "proof": "orders-api" }\`, with \`"proof": "new shipping-email"\` when no page fits and the worker must write it first (a plain string with \`(proof: orders-api)\` at its end also works). A repo with no guide yet needs a first unit that creates it (\`pstack:create-verification-skill\`, proven by driving one feature, proof \`new <app>\`), and every other unit in that repo comes \`after\` it. A scaffold unit proves that the project builds, starts, and leaves its means of verification behind.
- \`base\` (optional) is the branch the unit starts from and merges into; leave it out for the project's target branch, which is the repo's default branch unless CODE says otherwise.
- \`playbook\` is one of: ${p.playbooks.join(", ")}.
- \`scaffold\`: true marks the unit that builds a new project's skeleton. ${p.scaffoldSkills?.length ? `This project names scaffold skills (${p.scaffoldSkills.join(", ")}): when a repo has no project skeleton yet, make its first unit a scaffold unit and let later units build on it.` : "This project names no scaffold skills; leave it false."}${p.references?.length ? `\n- Workers get read-only checkouts of reference repos that already do it right (${p.references.join(", ")}); point at them in \`context\` when a unit should follow their shape.` : ""}
- \`tag\`: a tag name such as "v0.23.0", on the unit whose merge should be released. Yagura puts the tag on the commit that merges that unit and pushes it to the forge itself, which is what starts a release workflow. A worker cannot push a tag, so never write a unit whose work is to tag or to push one; put \`tag\` on the unit that bumps the version.
- \`disagreement\` (optional): when a unit fixes forward something the developer disagreed with (listed under "The developer disagrees" with a D number), set it to that number, e.g. 4 for D4. Every open disagreement needs such a unit, or a planner gate that asks the developer how to proceed.
- \`refs\` (optional) lists issue keys the unit addresses, e.g. "gitlab#123"; the project's own refs are added automatically.
- A stuck unit can be retried with a note that changes what the next attempt does, split into new units, or cancelled. A unit whose lead has a question open for the developer cannot be retried: leave it until the developer answers.
- When the developer has agreed to narrow a unit's scope (see SCOPE CHANGES in the status), the plan must say who owns each outcome the unit dropped: \`scope: [{ "change": N, "covers": [{ "outcome": <dropped outcome number>, "by": "U12" | "<key of a unit you add>" | "none", "why": "…" }] }]\`. Give it to an existing unit (or add one) so the work is not lost; use \`none\` only when the outcome truly needs no owner, and say why. yagura rejects the plan until every dropped outcome is covered, and the narrowed unit waits for this plan. Never amend that unit's acceptance yourself.
- A unit that has not started can be amended in place, including its \`after\` (the list replaces its old one). That includes one stuck because a unit it comes after was dropped: a new \`after\` makes it wait again. To move units off a stuck one, amend their \`after\`; do not cancel and re-add them.
- Ask the human only for a product or preference decision no experiment can settle, with a default.
- Set "done": true only when the DONE WHEN condition is met by merged work.

## METHOD
Load the yagura-planner skill first and follow it.

## REPORT
${recordInstructions(
  ["plan"],
  [
    "- Write the delta to a file in your scratch directory and record it with `yagura plan --file <path>`. yagura checks it the way applying it would (schema, repos, dependencies) and says at once what to fix; run it again with the corrected file. The delta has this shape:",
  ],
)}

\`\`\`json
{
  "add": [
    {
      "key": "discount-on-create",
      "repo": "${p.repos[0]?.id ?? "repo-id"}",
      "title": "a short name a person scans in a list, under 100 characters",
      "goal": "what must be true when the unit is done, as detailed as a stranger needs to execute it",
      "acceptance": [{ "outcome": "checkable outcome", "proof": "page-name" }, "another"],
      "context": ["why this comes now, decisions already made, files or docs to read first"],
      "playbook": "feature",
      "after": ["U1"]
    }
  ],
  "amend": [{ "unit": "U4", "after": ["discount-on-create"] }],
  "retry": [{ "unit": "U2", "note": "what the next attempt must do differently" }],
  "cancel": [{ "unit": "U5", "reason": "why it is no longer needed" }],
  "gates": [],
  "scope": [],
  "done": false,
  "summary": "what this plan does and why"
}
\`\`\`

## STANDING ORDERS
${p.standing.trim() || "(none)"}
`;
}
