import type { RequestLink } from "../api";
import { readRequestLabel } from "../lib/gates";

export function ReadRequest({ request }: { request: RequestLink | null | undefined }) {
  if (!request) return null;
  return (
    <a className="btn" href={request.url} target="_blank" rel="noreferrer">
      {readRequestLabel(request.forge)}
    </a>
  );
}
