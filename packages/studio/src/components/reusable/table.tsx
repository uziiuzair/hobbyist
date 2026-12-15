/**
 * Table
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Aug 20, 2026
 */

import type { ReactNode } from "react";
import { cn } from "../../utils/cn";

export interface Column<T> {
  key: string;
  header: ReactNode;
  /** Alignment and width live here, on the column, so header and cell cannot disagree. */
  className?: string;
  cell: (row: T) => ReactNode;
}

interface TableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /** Makes the whole row a destination. The first cell carries the link text. */
  rowHref?: (row: T) => string;
  /** Shown in place of the body when there are no rows. */
  empty?: ReactNode;
  className?: string;
}

/**
 * A real <table>, not a grid of divs. Screen readers announce column headers
 * with the cell, which is the entire reason these pages are tables rather
 * than lists: "Ready, state" is useful, "Ready" alone is not.
 *
 * A linked row wraps its first cell rather than the row itself, because an
 * <a> cannot contain <td> siblings and a row level onClick is not reachable
 * by keyboard without rebuilding what a link already does.
 */
export const Table = <T,>(props: TableProps<T>) => {
  const { columns, rows, rowKey, rowHref, empty, className } = props;

  if (rows.length === 0 && empty !== undefined) {
    return (
      <div className="border-line bg-surface rounded-panel border p-6">
        {empty}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "border-line bg-surface rounded-panel overflow-x-auto border",
        className,
      )}
    >
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                // The column's own classes come first, so its alignment
                // carries to the head and the head keeps its own type.
                className={cn(
                  "text-left",
                  column.className,
                  "border-line-strong text-ink-3 text-label border-b px-2.5 py-1.5 font-mono whitespace-nowrap uppercase",
                )}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            // `group` so a hovered row can lift its dim text: ink-3 does not
            // hold contrast on the hover fill.
            <tr
              key={rowKey(row)}
              className="group border-line hover:bg-surface-hover border-b last:border-b-0"
            >
              {columns.map((column, index) => (
                <td
                  key={column.key}
                  className={cn(
                    "text-ink-2 h-8 px-2.5 py-0 align-middle",
                    column.className,
                  )}
                >
                  {index === 0 && rowHref !== undefined ? (
                    <a
                      className="text-ink underline-offset-2 hover:underline"
                      href={rowHref(row)}
                    >
                      {column.cell(row)}
                    </a>
                  ) : (
                    column.cell(row)
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
