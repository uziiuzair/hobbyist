/**
 * Button
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Aug 16, 2026
 */

import { cn } from "../../utils/cn";

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /**
   * `primary` is filled with ink and there is one per screen or modal.
   * `danger` is the quiet red-text button that opens a confirmation, and
   * `danger-solid` is the one inside it that does the deed. No variant is
   * green: green means awake.
   */
  variant?: "default" | "primary" | "danger" | "danger-solid" | "ghost";
  size?: "regular" | "small";
}

export const Button = (props: ButtonProps) => {
  const {
    variant = "default",
    size = "regular",
    className,
    children,
    ...rest
  } = props;

  return (
    <button
      {...rest}
      className={cn(
        // Button Variant
        variant == "primary"
          ? "on-action bg-action text-on-action border-action font-semibold hover:bg-action-hover hover:border-action-hover"
          : variant == "danger-solid"
            ? "bg-danger text-on-danger border-danger font-semibold hover:bg-danger-hover hover:border-danger-hover"
            : variant == "danger"
              ? "bg-surface-raised border-line-control text-danger font-medium hover:bg-surface-hover"
              : variant == "ghost"
                ? "bg-transparent border-transparent text-ink-2 font-medium hover:text-ink"
                : "bg-surface-raised border-line-control text-ink font-medium hover:bg-surface-hover",

        // Button Size. Controls are 28px tall, and 24px inside a row.
        size == "small" ? "h-6 px-2 text-xs" : "h-7 px-3 text-sm",

        // Button Defaults
        "inline-flex flex-none items-center justify-center gap-2 rounded-control border",
        "font-sans cursor-pointer whitespace-nowrap",
        "transition-colors duration-[120ms]",

        // Button Disabled. Greyed, not faded: a faded primary still reads
        // as the thing to press.
        "disabled:bg-surface disabled:border-line disabled:text-ink-3 disabled:cursor-not-allowed",

        // Extended CSS
        className,
      )}
    >
      {children}
    </button>
  );
};
