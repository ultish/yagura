import { useState } from "react";
import { saveOrder, savedOrder, type TimeOrder } from "../lib/sort";

export function useTimeOrder(): [TimeOrder, () => void] {
  const [order, setOrder] = useState<TimeOrder>(savedOrder);
  const flip = () => {
    const next: TimeOrder = order === "oldest" ? "newest" : "oldest";
    saveOrder(next);
    setOrder(next);
  };
  return [order, flip];
}

export function OrderToggle({ order, onFlip }: { order: TimeOrder; onFlip: () => void }) {
  return (
    <button
      type="button"
      className="hub-sort"
      onClick={onFlip}
      title={order === "oldest" ? "Showing the oldest first; click for the newest first" : "Showing the newest first; click for the oldest first"}
    >
      {order === "oldest" ? "Oldest first ↑" : "Newest first ↓"}
    </button>
  );
}
