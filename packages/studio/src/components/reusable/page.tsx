/**
 * Page
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Aug 20, 2026
 */

import type { ReactNode } from "react";
import { Wrapper } from "./wrapper";

interface PageProps {
  title: ReactNode;
  /** The sentence under the title. What this page is for, not how to use it. */
  description?: ReactNode;
  /** Buttons in the top right, in the order they are least to most final. */
  actions?: ReactNode;
  /** Sits under the head, above the content: for a status the whole page shares. */
  banner?: ReactNode;
  wide?: boolean;
  children?: ReactNode;
}

/**
 * The head every list page shares. It exists because the resource pages are
 * the same page five times over with a different noun in it, and the moment
 * that head is copied five times the fifth one drifts.
 */
export const Page = (props: PageProps) => {
  const { title, description, actions, banner, wide, children } = props;

  return (
    <Wrapper wide={wide}>
      <div className="flex flex-col gap-4 pt-6 pb-12">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex min-w-0 flex-col">
            <h1 className="text-ink text-display flex items-center gap-2">
              {title}
            </h1>
            {description !== undefined && (
              <p className="text-ink-2 max-w-[68ch] text-sm">{description}</p>
            )}
          </div>
          {actions !== undefined && (
            <div className="flex flex-none flex-wrap items-center gap-2">
              {actions}
            </div>
          )}
        </header>

        {banner}
        {children}
      </div>
    </Wrapper>
  );
};
