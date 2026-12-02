/**
 * What a member sees
 *
 * A person who is signed in and has no CLI access. Studio is the control
 * plane and none of it is theirs, so they get this page and not the shell:
 * who they are signed in as, where, and the plain fact that there is nothing
 * for them to open yet. Apps are not built (ADR 0025). When they are, this is
 * where a person's apps will be listed. It says so without promising a date.
 */

import * as api from "../api.js";
import { cn } from "../utils/cn.js";
import { Button } from "../components/reusable/button.js";

export function Member({
  who,
  org,
  onLogout,
}: {
  who: api.Who | undefined;
  org: { name: string } | null | undefined;
  onLogout: () => void;
}) {
  const name = api.describeWho(who) ?? "You";
  const place = org === null || org === undefined ? "this box" : org.name;

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand">
          <span className="login-mark" aria-hidden="true">
            <i />
          </span>
          <div>
            <div className="login-title">Hello, {name}</div>
            <div className="login-sub">You are signed in to {place}</div>
          </div>
        </div>
        <div className={cn("card", "p-4.5")}>
          <div className="stack">
            <p className="text-ink text-sm font-medium">
              There is nothing for you to open yet.
            </p>
            <p className="text-ink-2 text-sm leading-relaxed">
              This is where your apps will be, once {place} has some. None is
              set up at the moment. If you were expecting to use the command
              line or Studio, ask an admin of {place} to give you CLI access.
            </p>
            <div className="flex items-center justify-end pt-2">
              <Button type="button" variant="ghost" onClick={onLogout}>
                Sign out
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
