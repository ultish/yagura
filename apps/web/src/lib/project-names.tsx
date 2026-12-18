import { createContext, useCallback, useContext, type ReactNode } from "react";
import { useApi, type ProjectSummary } from "../api";

const byId = (id: string) => id;
const Names = createContext<(id: string) => string>(byId);

// Most records carry only a project's id; this is where the dashboard turns it into the name a person reads.
export function ProjectNames({ children }: { children: ReactNode }) {
  const { data } = useApi<ProjectSummary[]>("/api/projects");
  const name = useCallback((id: string) => data?.find((s) => s.project.id === id)?.project.name ?? id, [data]);
  return <Names.Provider value={name}>{children}</Names.Provider>;
}

export const useProjectName = () => useContext(Names);

// For labels such as "billing/U3": the leading id becomes the name. @mentions keep the id and never pass through here.
export function useRefName(): (ref: string) => string {
  const name = useProjectName();
  return useCallback((ref: string) => ref.replace(/^[a-z][a-z0-9-]*(?=\/|$)/, name), [name]);
}
