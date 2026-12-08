/**
 * Resource Page
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Aug 20, 2026
 */

import type { ReactNode } from "react";
import type { NavItem } from "../nav.js";
import { statusLabel } from "../nav.js";
import { Page } from "./reusable/page.js";
import { Badge } from "./reusable/badge.js";

/**
 * The frame every resource list shares: the nav entry's own title and
 * sentence, its status badge, and the three states a list can be in before it
 * is a list (failed, loading, ready).
 *
 * Taking the title and description from the nav entry rather than a prop is
 * the point. The rail and the page it opens cannot describe the same feature
 * differently, because there is only one description.
 */
export function ResourcePage({
  item,
  error,
  loading,
  actions,
  children,
}: {
  item: NavItem;
  error: string | null;
  loading: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const label = statusLabel(item.status);

  return (
    <Page
      title={
        <span className="flex items-center gap-2">
          {item.label}
          {label !== null && (
            <Badge tone={item.status === "preview" ? "neutral" : "soon"}>
              {label}
            </Badge>
          )}
        </span>
      }
      description={item.blurb}
      actions={actions}
    >
      {error !== null ? (
        <div className="notice notice-danger">{error}</div>
      ) : loading ? (
        <span className="text-ink-2 text-sm">Loading</span>
      ) : (
        children
      )}
    </Page>
  );
}

/** What a list says when the project genuinely holds none of this kind. */
export function EmptyList({ title, hint }: { title: string; hint: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <h3 className="text-ink text-title">{title}</h3>
      <p className="text-ink-2 max-w-[68ch] text-sm">{hint}</p>
    </div>
  );
}
