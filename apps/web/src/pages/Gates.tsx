import { CollapsibleSection } from "../ui/CollapsibleSection";
import { useProjectName } from "../lib/project-names";
import { useApi, type BellItem, type Gate } from "../api";
import { clock } from "../lib/format";
import { Inline } from "../lib/markdown";
import { Link } from "../ui/Link";
import { BellRow } from "../ui/rows";
import { ClampCell, StatusCell, Table, TableRow, type Col } from "../ui/Table";

const RESOLVED: Col[] = [
  { label: "Where", width: 260 },
  { label: "The question" },
  { label: "Outcome", width: 200 },
  { label: "When", width: 120, num: true, drop: 1 },
];

interface Inbox {
  waiting: BellItem[];
  resolved: (Gate & { unit: { seq: number; title: string } | null })[];
}

const GROUPS: { title: string; test: (i: BellItem) => boolean }[] = [
  { title: "Questions", test: (i) => i.kind === "gate" && i.gate.kind !== "report" },
  { title: "Proposals waiting for Go", test: (i) => i.kind === "proposal" },
  { title: "Blocked work", test: (i) => i.kind === "blocked" },
  { title: "Reports to read", test: (i) => i.kind === "gate" && i.gate.kind === "report" },
];

export function Gates() {
  const projectName = useProjectName();
  const { data, error } = useApi<Inbox>("/api/inbox");
  return (
    <main className="gates-page" style={{ padding: "26px 36px 48px", display: "flex", flexDirection: "column", gap: 24 }}>
      <h1 className="serif" style={{ margin: 0, fontSize: 34, fontWeight: 600 }}>
        Gates
      </h1>
      <div className="muted" style={{ fontSize: 14, marginTop: -12 }}>
        Everything waiting for you, across projects. A question with a default takes it when its time runs out (<Link to="/settings">gates.timeout_hours</Link>
        ); one whose default is hold waits for you.
      </div>
      {error && <div className="s-bell">{error}</div>}
      {data && data.waiting.length === 0 && <div className="empty">Nothing is waiting for you.</div>}
      {data &&
        GROUPS.map((g) => {
          const list = data.waiting.filter(g.test);
          if (!list.length) return null;
          return (
            <section key={g.title}>
              <div className="gh">
                <h2 className="h2">{g.title}</h2>
                <span className="n">{list.length}</span>
              </div>
              {list.map((i) => (
                <BellRow key={i.id} item={i} showProject />
              ))}
            </section>
          );
        })}
      {data && data.resolved.length > 0 && (
        <CollapsibleSection storageKey="gates.resolved" title="Resolved recently" count={data.resolved.length}>
          <Table cols={RESOLVED}>
            {data.resolved.map((g) => {
              const to = g.unit ? `/p/${g.projectId}/u/${g.unit.seq}` : `/p/${g.projectId}`;
              return (
                <TableRow key={g.id} linked>
                  <td className="tbl-name">
                    <Link to={to}>{g.unit ? `${projectName(g.projectId)} · U${g.unit.seq}` : projectName(g.projectId)}</Link>
                  </td>
                  <ClampCell title={g.question}>
                    <Inline text={g.question} />
                  </ClampCell>
                  <StatusCell tone={g.state === "defaulted" ? "lamp" : g.state === "answered" ? "pine" : "muted"}>
                    {g.state === "defaulted" ? `Took the default: ${g.answer}` : g.state === "cancelled" ? "Cancelled" : `Answered: ${g.answer}`}
                  </StatusCell>
                  <td className="tbl-num">{clock(g.resolvedAt)}</td>
                </TableRow>
              );
            })}
          </Table>
        </CollapsibleSection>
      )}
    </main>
  );
}
