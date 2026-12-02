import { Bell } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { navigate, useApi, type BellItem } from "../api";
import { announce, faviconHref, newItems, tabTitle } from "../lib/bellalert";

// Rings outside the page: the tab's title carries the count, its icon gets a lamp (and, while the tab is hidden, blinks;
// half as fast when motion is reduced), and a new item raises a desktop notification when this tab is not the one in view.
export function BellAlert() {
  const items = useApi<BellItem[]>("/api/bell").data;
  const count = items?.length ?? 0;
  const seen = useRef<Set<string> | null>(null);
  const supported = typeof Notification !== "undefined";
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(supported ? Notification.permission : "unsupported");

  useEffect(() => {
    document.title = tabTitle(count);
  }, [count]);

  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) return;
    link.href = faviconHref(count > 0);
    if (!count) return;
    const period = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 2000 : 1000;
    let blink: Worker | null = null;
    const sync = () => {
      blink?.terminate();
      blink = null;
      link.href = faviconHref(true);
      if (!document.hidden) return;
      let on = true;
      blink = ticker(period);
      blink.onmessage = () => {
        on = !on;
        link.href = faviconHref(on);
      };
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      blink?.terminate();
    };
  }, [count]);

  useEffect(() => {
    if (!items) return;
    if (seen.current === null) {
      seen.current = new Set(items.map((i) => i.id));
      return;
    }
    const fresh = newItems(seen.current, items);
    for (const i of items) seen.current.add(i.id);
    if (permission !== "granted" || document.hasFocus()) return;
    for (const item of fresh) {
      const a = announce(item);
      const n = new Notification(a.title, { body: a.body, tag: item.id, icon: faviconHref(true) });
      n.onclick = () => {
        window.focus();
        navigate(a.href);
        n.close();
      };
    }
  }, [items, permission]);

  if (permission !== "default") return null;
  return (
    <button
      type="button"
      className="mono hdr-pill bell-notify"
      aria-label="Notify me when something needs me"
      title="Show a desktop notification when something needs you and this tab is in the background"
      onClick={() => void Notification.requestPermission().then(setPermission)}
    >
      <Bell size={13} strokeWidth={1.75} aria-hidden="true" />
      <span className="bell-label">notify me</span>
    </button>
  );
}

// Chrome wakes a page's chained timers at most once a minute after its tab has been hidden for five minutes; a
// dedicated worker's timers are not throttled that way, so the blink keeps time from one.
function ticker(ms: number): Worker {
  return new Worker(`data:text/javascript,${encodeURIComponent(`setInterval(() => postMessage(0), ${ms})`)}`);
}
