import { useLayoutEffect, useRef, type ComponentPropsWithRef } from "react";

// A message field: one line that grows to MAX_HEIGHT and then scrolls. Enter sends, Shift+Enter adds a line.
const MAX_HEIGHT = 220;

export function SendTextarea({ ref, value, onSend, onKeyDown, style, ...rest }: ComponentPropsWithRef<"textarea"> & { value: string; onSend: () => void }) {
  const own = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = own.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, MAX_HEIGHT)}px`;
  }, [value]);

  return (
    <textarea
      {...rest}
      ref={(el) => {
        own.current = el;
        if (ref && typeof ref === "object") ref.current = el;
      }}
      rows={1}
      value={value}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented || e.key !== "Enter" || e.shiftKey) return;
        e.preventDefault();
        onSend();
      }}
      style={{
        display: "block",
        width: "100%",
        minHeight: 44,
        resize: "none",
        overflowY: "auto",
        fontSize: 15,
        lineHeight: 1.45,
        background: "var(--bg)",
        border: "1px solid var(--btnline)",
        borderRadius: 4,
        padding: "10px 12px",
        ...style,
      }}
    />
  );
}
