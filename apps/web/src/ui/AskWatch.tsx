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
  onSent,
  onNew,
}: {
  threadId: number | null;
  mention: string;
  onSent: Parameters<typeof Composer>[0]["onSent"];
  onNew: () => void;
}) {
  const view = useApi<ThreadView>(threadId === null ? null : `/api/threads/${threadId}`);
  const { pane, column, followEnd } = useFollowEnd(threadId, null, view.data);
  const [draft, setDraft] = useState({ text: mention, key: 0 });
  const box = useRef<HTMLDivElement>(null);
  const touch = useMediaQuery("(pointer: coarse)");
  // The composer's own autoFocus runs before the dialog is shown, which then focuses its close button.
  useEffect(() => {
    if (touch) return;
    const t = setTimeout(() => box.current?.querySelector("textarea")?.focus(), 0);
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
            <p className="muted">Ask the watchman about this unit. The conversation is saved when you send the first message.</p>
          ) : (
            <>
              {v && v.thread.state !== "open" && <p className="muted">This conversation is closed. Writing in it reopens it.</p>}
              <Messages threadId={threadId} view={view} onEdit={(text) => setDraft({ text, key: Date.now() })} />
            </>
          )}
        </div>
      </div>
      <div ref={box}>
        <Composer
          threadId={threadId}
          busy={v?.busy ?? false}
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

export function AskWatch({ projectId, seq, originThreadId }: { projectId: string; seq: number; originThreadId: number | null }) {
  const token = `${projectId}/U${seq}`;
  const narrow = useMediaQuery(PANELS);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  // Kept only for a message sent without the mention, which the search below cannot find again.
  const unfindable = useRef<number | null>(null);
  const show = async () => {
    setOpen(true);
    if (unfindable.current !== null) return setChosen({ threadId: unfindable.current, key: 0 });
    const hits = await api<{ threadId: number }[]>(`/api/mentions/${encodeURIComponent(token)}/messages`).catch(() => []);
    setChosen({ threadId: hits[0]?.threadId ?? originThreadId, key: 0 });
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
              onNew={() => {
                unfindable.current = null;
                setChosen({ threadId: null, key: chosen.key + 1 });
              }}
              onSent={({ threadId, text }) => {
                unfindable.current = new RegExp(`@${token}(?![\\w/])`).test(text) ? null : threadId;
                setChosen({ threadId, key: chosen.key });
              }}
            />
          )}
        </Slideout>
      )}
    </>
  );
}
