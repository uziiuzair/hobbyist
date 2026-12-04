import { cn } from "../../utils/cn";

/**
 * The column every page shares. Content is left aligned, never centred, so
 * the breadcrumb, the page title and the first column of every table start
 * on one line. A wide page (the workbench) runs to the edge.
 */
export const Wrapper = ({
  wide = false,
  children,
}: {
  wide?: boolean;
  children?: React.ReactNode;
}) => {
  return (
    <div className={cn("w-full min-w-0", wide ? "px-3" : "max-w-[1180px] px-6 max-[900px]:px-4")}>
      {children}
    </div>
  );
};
