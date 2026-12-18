import { useState } from "react";
import { api, type Project } from "../api";
import { useAction } from "./rows";

const NAME_MAX = 100;

export function ProjectTitle({ project, onSaved }: { project: Project; onSaved: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const action = useAction();
  const save = () =>
    action.run(async () => {
      await api(`/api/projects/${project.id}/options`, { body: { name: text } });
      setText(null);
      onSaved();
    });
  const heading = { margin: 0, fontSize: 42, fontWeight: 600, minWidth: 0, overflowWrap: "anywhere" } as const;
  if (text === null)
    return (
      <div className="story-titlebar" style={{ minWidth: 0 }}>
        <h1 className="serif" style={heading}>
          {project.name}
        </h1>
        {project.name !== project.id && (
          <span className="mono muted" style={{ fontSize: 13 }} title="The project's id: what @mentions and the CLI take">
            @{project.id}
          </span>
        )}
        <button type="button" className="story-rename mono" onClick={() => setText(project.name)}>
          rename
        </button>
      </div>
    );
  return (
    <form
      className="story-titlebar"
      style={{ flex: "1 1 320px", minWidth: 0 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) void save();
      }}
    >
      <input
        className="serif story-title story-title-input"
        aria-label="Project name"
        value={text}
        maxLength={NAME_MAX}
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && setText(null)}
      />
      <button type="submit" className="btn sm lamp" disabled={action.busy || !text.trim() || text.trim() === project.name}>
        Save
      </button>
      <button type="button" className="btn sm" onClick={() => setText(null)}>
        Cancel
      </button>
      {action.error && <span className="s-bell">{action.error}</span>}
    </form>
  );
}
