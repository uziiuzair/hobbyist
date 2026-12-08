/**
 * Select
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Aug 16, 2026
 */

import type { ReactNode } from "react";
import {
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
} from "@headlessui/react";
import { cn } from "../../utils/cn";
import { CheckIcon, ChevronDownIcon } from "./icons";

/**
 * A Listbox, not a Menu.
 *
 * The two look alike and mean different things: a menu fires commands and
 * forgets them, a select holds a value and shows which one is held. This is
 * the second, because that is what the only native `<select>` left in Studio
 * does (the database picker that steers the activity chart and the three
 * buttons beside it). An action dropdown is a separate component, and naming
 * it Menu keeps the difference visible at the import.
 *
 * The trigger is deliberately Button's geometry, class for class, since the
 * two sit shoulder to shoulder in a page-actions row and any drift in radius,
 * padding or border shows up as a misaligned edge.
 */
export interface SelectOption<T> {
  value: T;
  label: string;
  /** Second line under the label. Room for the fact that disambiguates two similar options. */
  description?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

interface SelectProps<T> {
  /** null means nothing is chosen yet, which is what renders the placeholder. */
  value: T | null;
  onChange: (value: T) => void;
  options: SelectOption<T>[];
  placeholder?: string;
  /**
   * Compares two values. Needed only when T is an object, since the default
   * is reference equality and two structurally equal objects from separate
   * fetches would otherwise never match.
   */
  by?: (a: T, b: T) => boolean;
  size?: "regular" | "small";
  disabled?: boolean;
  invalid?: boolean;
  /** Which edge the list hangs from. `end` for a trigger sitting at the right of a row. */
  align?: "start" | "end";
  /** Labels the trigger for screen readers when no visible <label> points at it. */
  label?: string;
  className?: string;
  optionsClassName?: string;
}

export const Select = <T,>(props: SelectProps<T>) => {
  const {
    value,
    onChange,
    options,
    placeholder = "Select",
    by,
    size = "regular",
    disabled = false,
    invalid = false,
    align = "start",
    label,
    className,
    optionsClassName,
  } = props;

  const same = by ?? ((a: T, b: T) => a === b);
  const selected =
    value === null ? undefined : options.find((o) => same(o.value, value));

  return (
    <Listbox
      value={value}
      // Narrowed on the way out: null is an input state (nothing chosen yet),
      // never something the list can hand back, since every option carries a
      // real value. The caller's onChange therefore never has to test for it.
      onChange={(next) => {
        if (next !== null) onChange(next);
      }}
      by={by as never}
      disabled={disabled}
    >
      <ListboxButton
        aria-label={label}
        className={cn(
          // Select Sizing. Mirrors theme.css's own .select and .select-sm:
          // a full width form field, or an auto width control in a toolbar.
          size == "small"
            ? "w-auto h-6 px-2 text-xs gap-1.5"
            : "w-full h-7 px-2 text-sm gap-2",

          // Select Surface
          invalid
            ? "border-danger bg-ground text-ink"
            : "border-line-control bg-ground text-ink hover:border-ink-2",

          // Select Open. The focus ring is the global one, so an open
          // select only needs to hold its hovered edge.
          "data-open:border-ink-2",

          // Select Defaults. `group` is load-bearing: the chevron rotates off
          // the trigger's own data-open, and without it the arrow never turns.
          "group inline-flex items-center justify-between rounded-control border",
          "font-sans cursor-pointer whitespace-nowrap text-left",
          "data-disabled:border-line data-disabled:text-ink-3 data-disabled:cursor-not-allowed",
          "transition-colors duration-[120ms]",

          // Extended CSS
          className,
        )}
      >
        <span className="inline-flex items-center gap-2 truncate">
          {selected?.icon}
          <span className={cn("truncate", selected === undefined && "text-ink-3")}>
            {selected?.label ?? placeholder}
          </span>
        </span>

        <ChevronDownIcon
          className={cn(
            "shrink-0 text-ink-2 transition-transform duration-[120ms]",
            "group-data-open:rotate-180",
            size == "small" ? "size-3.5" : "size-4",
          )}
        />
      </ListboxButton>

      <ListboxOptions
        transition
        anchor={`bottom ${align}`}
        className={cn(
          // Select Menu. Every menu in the interface is this one thing:
          // a raised surface, the stronger line, and the pop shadow.
          "z-30 w-(--button-width) min-w-40 max-h-[340px] overflow-y-auto",
          "rounded-panel border border-line-strong bg-surface-raised p-1",
          "shadow-pop [--anchor-gap:4px] focus:outline-none",

          // Select Menu Motion. A fade, and nothing else.
          "transition duration-[180ms] ease-out data-closed:opacity-0",

          // Extended CSS
          optionsClassName,
        )}
      >
        {options.map((option, index) => (
          <ListboxOption
            key={index}
            value={option.value}
            disabled={option.disabled}
            className={cn(
              "group flex min-h-7 w-full items-center gap-2 rounded-mark px-2 py-1",
              "cursor-pointer text-sm text-ink select-none",
              // Focus is keyboard and pointer both, which is why the hover
              // tint is bound to data-focus rather than :hover: arrowing down
              // the list has to look like moving through it.
              "data-focus:bg-surface-hover",
              "data-selected:font-semibold",
              "data-disabled:text-ink-3 data-disabled:cursor-not-allowed",
            )}
          >
            {option.icon}

            <span className="flex min-w-0 flex-col">
              <span className="truncate">{option.label}</span>
              {option.description !== undefined && (
                <span className="truncate text-xs text-ink-2">
                  {option.description}
                </span>
              )}
            </span>

            {/* Held rather than conditionally rendered: a tick that appears
                and disappears reflows every label beside it as the selection
                moves down the list. */}
            <CheckIcon
              aria-hidden="true"
              className="ml-auto size-4 shrink-0 text-ink opacity-0 group-data-selected:opacity-100"
            />
          </ListboxOption>
        ))}
      </ListboxOptions>
    </Listbox>
  );
};
