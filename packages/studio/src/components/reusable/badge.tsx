/**
 * Badge
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Aug 20, 2026
 */

import { cn } from "../../utils/cn";

interface BadgeProps {
  /**
   * A badge is a word in mono capitals inside a hairline. `soon` has a
   * dashed edge, which reads as provisional without the row being read.
   * `caution` and `danger` are the only two that carry colour, and both are
   * state: a person trusted with the box, and something that failed.
   * `solid` is filled with ink, for the one fact a row leads with.
   */
  tone?: "neutral" | "soon" | "caution" | "danger" | "solid";
  className?: string;
  children?: React.ReactNode;
}

export const Badge = (props: BadgeProps) => {
  const { tone = "neutral", className, children } = props;

  return (
    <span
      className={cn(
        // Badge Tone
        tone == "soon"
          ? "border-dashed border-line-strong text-ink-2"
          : tone == "caution"
            ? "border-waking text-waking"
            : tone == "danger"
              ? "border-danger text-danger"
              : tone == "solid"
                ? "border-action bg-action text-on-action"
                : "border-line-strong text-ink-2",

        // Badge Defaults
        "inline-flex h-[18px] flex-none items-center rounded-mark border px-1.5",
        "font-mono text-[10px] font-medium tracking-[0.08em] uppercase whitespace-nowrap",

        // Extended CSS
        className,
      )}
    >
      {children}
    </span>
  );
};
