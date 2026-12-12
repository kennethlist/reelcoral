import { useState } from "react";

interface Props {
  page: number;
  total: number;
  limit: number;
  onPageChange: (page: number) => void;
}

interface PageItem {
  page: number;
  landmark: boolean; // a jump point, drawn quietly; the rest are full buttons
  gapBefore: boolean; // pages were skipped before this one
  minor: boolean; // every other landmark: hidden on small screens
}

function getPageNumbers(current: number, total: number): PageItem[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => ({ page: i + 1, landmark: false, gapBefore: false, minor: false }));
  }

  const core = new Set<number>([1, total]);

  // The current page and its neighbours (a run of five near either end).
  const lo = current <= 4 ? 1 : current >= total - 3 ? total - 4 : current - 1;
  const hi = current <= 4 ? 5 : current >= total - 3 ? total : current + 1;
  for (let i = lo; i <= hi; i++) core.add(i);

  // Landmarks for jumping across a long list: every ~15% of the way through,
  // on round numbers (multiples of the step) so they stay put while paging.
  // Ones too close to the current run are left out to keep the bar short.
  const landmarks = new Set<number>();
  let step = 0;
  if (total > 12) {
    step = Math.max(2, Math.round(total * 0.15));
    if (step >= 10) step = Math.round(step / 5) * 5;
    for (let p = step; p < total; p += step) {
      if (!core.has(p) && (p < lo - step / 2 || p > hi + step / 2)) landmarks.add(p);
    }
  }

  // Sorted, marking gaps; a gap of a single page shows that page instead.
  const sorted = [...core, ...landmarks].sort((a, b) => a - b);
  // On small screens only every other landmark shows (odd multiples of the
  // step drop out), so the bar fits on one line; not when the step is so
  // small that the landmarks run into each other.
  const isMinor = (p: number) => landmarks.has(p) && step >= 4 && (p / step) % 2 === 1;
  const items: PageItem[] = [];
  let prev = 0;
  for (const p of sorted) {
    if (p - prev === 2) items.push({ page: p - 1, landmark: landmarks.has(p) || landmarks.has(prev), gapBefore: false, minor: false });
    items.push({ page: p, landmark: landmarks.has(p), gapBefore: p - prev > 2, minor: isMinor(p) });
    prev = p;
  }
  return items;
}

const btn =
  "px-2 py-1 rounded text-sm transition-colors cursor-pointer disabled:cursor-default";
const navBtn = `${btn} bg-gray-800 disabled:opacity-30 hover:bg-gray-700`;

export default function Pagination({ page, total, limit, onPageChange }: Props) {
  // limit 0 means the caller asked for everything in one go — nothing to page.
  const totalPages = limit > 0 ? Math.ceil(total / limit) : 1;
  const [jumpValue, setJumpValue] = useState("");

  if (totalPages <= 1) return null;

  const pages = getPageNumbers(page, totalPages);

  function handleJump() {
    const num = parseInt(jumpValue, 10);
    if (num >= 1 && num <= totalPages && num !== page) {
      onPageChange(num);
    }
    setJumpValue("");
  }

  return (
    <div className="flex items-center gap-1.5 justify-center py-4 flex-wrap">
      {/* First / Prev */}
      <button
        onClick={() => onPageChange(1)}
        disabled={page <= 1}
        className={`${navBtn} hidden sm:block`}
        title="First page"
      >
        &laquo;
      </button>
      <button
        onClick={() => onPageChange(page - 1)}
        disabled={page <= 1}
        className={navBtn}
        title="Previous page"
      >
        &lsaquo;
      </button>

      {/* Page numbers */}
      {pages.map(({ page: p, landmark, gapBefore, minor }) => (
        <button
          key={p}
          onClick={() => onPageChange(p)}
          className={`${btn} ${gapBefore ? "ml-2" : ""} ${minor ? "hidden sm:block" : ""} ${
            p === page
              ? "bg-blue-600 text-white"
              : landmark
              ? "text-xs text-gray-500 hover:text-gray-200 hover:bg-gray-800"
              : "bg-gray-800 text-gray-300 hover:bg-gray-700"
          }`}
        >
          {p}
        </button>
      ))}

      {/* Next / Last */}
      <button
        onClick={() => onPageChange(page + 1)}
        disabled={page >= totalPages}
        className={navBtn}
        title="Next page"
      >
        &rsaquo;
      </button>
      <button
        onClick={() => onPageChange(totalPages)}
        disabled={page >= totalPages}
        className={`${navBtn} hidden sm:block`}
        title="Last page"
      >
        &raquo;
      </button>

      {/* Jump to page */}
      {totalPages > 7 && (
        <div className="flex items-center gap-1 ml-2">
          <input
            type="number"
            min={1}
            max={totalPages}
            value={jumpValue}
            onChange={(e) => setJumpValue(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleJump()}
            placeholder="#"
            className="w-14 px-2 py-1 bg-gray-800 border border-gray-700 rounded text-sm text-center text-gray-200 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
          />
          <button onClick={handleJump} className={navBtn}>
            Go
          </button>
        </div>
      )}
    </div>
  );
}
