import { cn } from "../../utils/cn";

/**
 * The column every page shares. The column sits in the middle of the space
 * beside the rail, so a wide screen has an even margin on both sides. What
 * is inside it stays left aligned: the breadcrumb, the page title and the
 * first column of every table start on one line. A wide page (the
 * workbench) runs to the edge.
 */
export const Wrapper = ({
  wide = false,
  children,
}: {
  wide?: boolean;
  children?: React.ReactNode;
}) => {
  return (
    <div className={cn("w-full min-w-0", wide ? "px-3" : "mx-auto max-w-[1180px] px-6 max-[900px]:px-4")}>
      {children}
    </div>
  );
};
