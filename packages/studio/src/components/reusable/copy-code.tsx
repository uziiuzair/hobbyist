import { useState } from "react";
import { CheckIcon, CopyIcon } from "./icons";

export const CopyCode = ({ children }: { children: string }) => {
  const [copied, setCopied] = useState<boolean>(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(children);
    setCopied(true);
    setTimeout(() => setCopied(false), 1000);
  };

  return (
    <span className="border-line-strong inline-flex items-center gap-1.5 rounded-mark border px-1.5 align-middle">
      <code className="text-ink text-data font-mono">{children}</code>
      <button
        type="button"
        aria-label={copied ? "Copied" : "Copy"}
        onClick={handleCopy}
        className="text-ink-2 hover:text-ink cursor-pointer border-0 bg-transparent p-0"
      >
        {copied ? (
          <CheckIcon className="size-3.5" />
        ) : (
          <CopyIcon className="size-3.5" />
        )}
      </button>
    </span>
  );
};
