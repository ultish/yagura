import { MessagesSquare } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, useApi, type ThreadView } from "../api";
import { PANELS, useMediaQuery } from "../lib/media";
import { Composer, Messages, useFollowEnd } from "./Conversation";
import { Link } from "./Link";
import { Slideout } from "./Slideout";

// null is a conversation not yet saved: the first message creates it.
// `key` changes when the panel switches conversation, not when a new one is saved, so the composer keeps its state through the first send.
type Chosen = { threadId: number | null; key: number };

function Conversation({
  threadId,
  mention,
  about,
  onSent,
  onNew,
}: {
  threadId: number | null;
  mention: string;
  about: "project" | "unit";
  onSent: Parameters<typeof Composer>[0]["onSent"];
  onNew: () => void;
}) {
  const view = useApi<ThreadView>(threadId === null ? null : `/api/threads/${threadId}`);
  const { pane, column, followEnd } = useFollowEnd(threadId, null, view.data);
  const [draft, setDraft] = useState({ text: mention, key: 0 });
  const [returned, setReturned] = useState<{ text: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const touch = useMediaQuery("(pointer: coarse)");
  // The composer's own autoFocus runs before the dialog is shown, which then focuses its close button.
  // A textarea mounted with text keeps its caret at the start, ahead of the mention.
  useEffect(() => {
    const t = setTimeout(() => {
      const input = box.current?.querySelector("textarea");
      if (!input) return;
      input.setSelectionRange(input.value.length, input.value.length);
      if (!touch) input.focus();
    }, 0);
    return () => clearTimeout(t);
  }, [touch]);
  const v = view.data;
  return (
    <>
      <div className="ask-tools">
        <span className="ask-title serif">{threadId === null ? "New conversation" : (v?.thread.title ?? "…")}</span>
        <button type="button" className="btn sm" onClick={onNew}>
          New conversation
        </button>
        <Link className="mono" to={threadId === null ? `/talk?say=${encodeURIComponent(mention)}` : `/talk/${threadId}`}>
          Open on Talk →
        </Link>
      </div>
      <div ref={pane} className="talk-pane">
        <div ref={column} style={{ flexGrow: 1, padding: "0 var(--talk-pad)" }}>
          {threadId === null ? (
            <p className="muted">Ask the watchman about this {about}. The conversation is saved when you send the first message.</p>
          ) : (
            <>
              {v && v.thread.state !== "open" && <p className="muted">This conversation is closed. Writing in it reopens it.</p>}
              <Messages threadId={threadId} view={view} onEdit={(text) => setDraft({ text, key: Date.now() })} onReturn={(text) => setReturned({ text })} />
            </>
          )}
        </div>
      </div>
      <div ref={box}>
        <Composer
          threadId={threadId}
          busy={v?.busy ?? false}
          turnId={v?.turnId ?? null}
          returned={returned}
          onStopped={view.reload}
          initial={draft.text}
          draftKey={draft.key}
          onSent={(sent) => {
            onSent(sent);
            view.reload();
            followEnd();
          }}
        />
      </div>
    </>
  );
}

export function AskWatch({ projectId, seq, originThreadId }: { projectId: string; seq?: number; originThreadId: number | null }) {
  const token = seq === undefined ? projectId : `${projectId}/U${seq}`;
  const narrow = useMediaQuery(PANELS);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const lastSent = useRef<{ threadId: number; messageId: number } | null>(null);
  const show = async () => {
    setOpen(true);
    const [latest] = await api<{ threadId: number; messageId: number }[]>(`/api/mentions/${encodeURIComponent(token)}/messages`).catch(() => []);
    const sent = lastSent.current;
    const mentionedSince = latest && (!sent || latest.messageId > sent.messageId);
    setChosen({ threadId: mentionedSince ? latest.threadId : (sent?.threadId ?? originThreadId), key: 0 });
  };
  const close = () => {
    setOpen(false);
    setChosen(null);
  };
  return (
    <>
      <button type="button" className="btn sm ask-watch-open" aria-haspopup="dialog" aria-expanded={open} onClick={() => void (open ? close() : show())}>
        <MessagesSquare size={16} strokeWidth={1.75} aria-hidden="true" />
        Ask the watch
      </button>
      {open && (
        <Slideout open onClose={close} label="Ask the watch" modal={narrow} className="ask-panel">
          {chosen && (
            <Conversation
              key={chosen.key}
              threadId={chosen.threadId}
              mention={`@${token} `}
              about={seq === undefined ? "project" : "unit"}
              onNew={() => setChosen({ threadId: null, key: chosen.key + 1 })}
              onSent={({ threadId, messageId }) => {
                lastSent.current = { threadId, messageId };
                setChosen({ threadId, key: chosen.key });
              }}
            />
          )}
        </Slideout>
      )}
    </>
  );
}
