import { SearchIcon } from "./icons";

/**
 * A search field: the same 28px control as every other input, with the
 * glass on the left.
 */
export const Search = (props: React.InputHTMLAttributes<HTMLInputElement>) => {
  const { className, ...rest } = props;

  return (
    <div className="search w-full">
      <SearchIcon className="size-3.5" />
      <input type="search" className="input" {...rest} />
    </div>
  );
};
