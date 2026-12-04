/**
 * Coming Soon Page
 *
 * The page behind every destination in the rail that is not ready. It shows
 * the shape of what will be there, blurred, with one notice on top: the name,
 * what it does, and that it is coming soon.
 *
 * It says nothing about how far along the work is. No phase, no status, no
 * route names, no account of what exists underneath (Uzair, 2026-12-04: no
 * development notes in the product, and packages/studio/test/
 * no-dev-notes.test.ts holds every file to it). A person reading this page
 * should learn what the feature is for, and nothing about our build.
 *
 * There is no waitlist and no date, because nothing here can promise one.
 */

import type { NavItem } from "../nav.js";
import { Page } from "../components/reusable/page.js";
import { Badge } from "../components/reusable/badge.js";

// One grey bar. Width is a percentage so a column of them reads as text of
// uneven length and not as a barcode.
function Bar({ width, tall = false }: { width: number; tall?: boolean }) {
  return (
    <span
      className={`bg-ink-3/30 block rounded-sm ${tall ? "h-4" : "h-2.5"}`}
      style={{ width: `${width}%` }}
    />
  );
}

// A list of things: a header row and some rows under it.
function TableSkeleton() {
  const rows = [
    [38, 52, 30, 44],
    [46, 34, 42, 28],
    [30, 58, 26, 50],
    [52, 40, 36, 32],
    [34, 46, 48, 40],
    [44, 30, 34, 54],
    [40, 54, 28, 36],
    [28, 42, 52, 46],
  ];
  return (
    <div className="border-line bg-surface rounded-card border">
      <div className="border-line grid grid-cols-4 gap-6 border-b px-4 py-3">
        {[22, 18, 26, 20].map((width, index) => (
          <Bar key={index} width={width} />
        ))}
      </div>
      {rows.map((row, index) => (
        <div
          key={index}
          className="border-line grid grid-cols-4 gap-6 border-b px-4 py-4 last:border-b-0"
        >
          {row.map((width, cell) => (
            <Bar key={cell} width={width} />
          ))}
        </div>
      ))}
    </div>
  );
}

// Numbers over time: a few tiles, and a chart under them.
function ChartSkeleton() {
  const columns = [34, 52, 44, 70, 58, 82, 64, 48, 76, 90, 60, 72, 54, 66];
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-3 gap-4">
        {[40, 55, 35].map((width, index) => (
          <div
            key={index}
            className="border-line bg-surface rounded-card flex flex-col gap-3 border p-4"
          >
            <Bar width={width} />
            <Bar width={28} tall />
          </div>
        ))}
      </div>
      <div className="border-line bg-surface rounded-card flex h-72 items-end gap-2 border p-4">
        {columns.map((height, index) => (
          <span
            key={index}
            className="bg-ink-3/30 flex-1 rounded-sm"
            style={{ height: `${height}%` }}
          />
        ))}
      </div>
    </div>
  );
}

// Settings: labelled fields, one under another.
function FormSkeleton() {
  return (
    <div className="border-line bg-surface rounded-card flex flex-col gap-6 border p-5">
      {[
        [18, 62],
        [24, 48],
        [16, 70],
        [22, 40],
        [20, 56],
        [26, 44],
      ].map(([label, field], index) => (
        <div key={index} className="flex flex-col gap-2.5">
          <Bar width={label as number} />
          <span
            className="border-line bg-surface-2 block h-9 rounded-sm border"
            style={{ width: `${field}%` }}
          />
        </div>
      ))}
    </div>
  );
}

export function Soon({ item }: { item: NavItem }) {
  const shape = item.shape ?? "table";

  return (
    <Page
      title={
        <span className="flex items-center gap-2.5">
          {item.label}
          <Badge tone="soon">Soon</Badge>
        </span>
      }
    >
      <div className="relative">
        {/* The shape of the page, out of focus and out of reach: hidden
            from a screen reader, and nothing in it can be clicked or
            tabbed to. */}
        <div
          aria-hidden="true"
          className="pointer-events-none blur-[4px] select-none"
        >
          {shape === "chart" ? (
            <ChartSkeleton />
          ) : shape === "form" ? (
            <FormSkeleton />
          ) : (
            <TableSkeleton />
          )}
        </div>

        <div className="absolute inset-0 flex items-center justify-center p-6">
          <div
            role="status"
            className="border-line-strong bg-surface/90 rounded-card flex max-w-md flex-col items-center gap-2.5 border px-7 py-6 text-center shadow-[var(--shadow-lift)] backdrop-blur-[12px]"
          >
            <Badge tone="soon">Coming soon</Badge>
            <h2 className="text-ink font-serif m-0 text-lg font-semibold tracking-tight">
              {item.label}
            </h2>
            <p className="text-ink-2 m-0 text-sm leading-relaxed">
              {item.blurb}
            </p>
          </div>
        </div>
      </div>
    </Page>
  );
}
