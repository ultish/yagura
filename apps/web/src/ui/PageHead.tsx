import { useCallback, type ReactNode } from "react";

export type PinVar = "--nav-h" | "--head-h" | "--tabs-h";

// Publishes an element's height as a CSS variable on the root while it is mounted, so whatever pins below it (and the scroll padding that keeps
// anchors clear of the pinned stack) starts exactly where it ends, however its contents wrap.
export function usePinnedHeight(name: PinVar) {
  return useCallback(
    (el: HTMLElement | null) => {
      if (!el) return;
      const root = document.documentElement.style;
      const watch = new ResizeObserver(() => root.setProperty(name, `${el.getBoundingClientRect().height}px`));
      watch.observe(el);
      return () => {
        watch.disconnect();
        root.removeProperty(name);
      };
    },
    [name],
  );
}

export function PageHead({ children, className }: { children: ReactNode; className?: string }) {
  const pin = usePinnedHeight("--head-h");
  return (
    <div ref={pin} className={className ? `page-head ${className}` : "page-head"}>
      {children}
    </div>
  );
}
