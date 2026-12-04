/**
 * The record of changes
 *
 * Who changed whose access, from what to what, and when. Read-only: nothing
 * here, and nothing in the daemon, can edit or remove a row. It records
 * changes to access, not what people then did with it.
 */

import { useEffect, useState } from "react";
import * as api from "../api.js";
import { Modal } from "../components/Modal.js";
import { Button } from "../components/reusable/button.js";

function when(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toLocaleString();
}

export function AccessChanges({ onClose }: { onClose: () => void }) {
  const [changes, setChanges] = useState<api.AccessChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .listAccessChanges()
      .then((result) => setChanges(result.changes))
      .catch((err: unknown) => {
        setChanges([]);
        setError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  return (
    <Modal
      title="History"
      description="Every change to who can do what on this box, newest first. Nothing here can be edited or removed."
      onClose={onClose}
      footer={
        <Button type="button" size="small" variant="ghost" onClick={onClose}>
          Close
        </Button>
      }
    >
      {error !== null && <div className="notice notice-danger">{error}</div>}
      {changes === null && <p className="text-ink-3 m-0 text-sm">Loading</p>}
      {changes !== null && changes.length === 0 && error === null && (
        <p className="text-ink-2 m-0 text-sm">Nothing has changed yet.</p>
      )}
      {changes !== null && changes.length > 0 && (
        <ol className="m-0 flex max-h-96 list-none flex-col gap-3 overflow-y-auto p-0">
          {changes.map((change, index) => (
            <li
              key={`${change.at}-${index}`}
              className="border-line flex flex-col gap-0.5 border-b pb-3 last:border-b-0 last:pb-0"
            >
              <span className="text-ink text-sm">
                {api.describeChange(change)}
              </span>
              <span className="text-ink-2 text-xs leading-normal">
                {change.before} <span aria-hidden="true">→</span>
                <span className="sr-only"> to </span> {change.after}
              </span>
              <span className="text-ink-3 text-xs">{when(change.at)}</span>
            </li>
          ))}
        </ol>
      )}
    </Modal>
  );
}
