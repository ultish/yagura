import { Fragment } from "react";
import { useProjectName } from "../lib/project-names";
import { CollapsibleSection } from "./CollapsibleSection";
import { Link } from "./Link";

export function ProjectLinks({
  projects,
  storageKey,
  empty = "no projects",
}: {
  projects: { id: string; state: string }[];
  storageKey: string;
  empty?: string;
}) {
  const projectName = useProjectName();
  const open = projects.filter((p) => p.state !== "closed");
  const closed = projects.filter((p) => p.state === "closed");
  const links = (list: typeof projects) =>
    list.map((p, i) => (
      <Fragment key={p.id}>
        {i > 0 && ", "}
        <Link to={`/p/${p.id}`}>{projectName(p.id)}</Link>
      </Fragment>
    ));

  if (!projects.length) return <span>{empty}</span>;
  return (
    <div className="project-links">
      {open.length > 0 && <span>{links(open)}</span>}
      <CollapsibleSection key={storageKey} storageKey={storageKey} title="Closed" count={closed.length}>
        {links(closed)}
      </CollapsibleSection>
    </div>
  );
}
