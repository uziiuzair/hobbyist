/**
 * What a member sees
 *
 * A person who is signed in and has no access to Studio. Studio is the
 * control plane and none of it is theirs, so they get this page and not the
 * shell: who they are signed in as, where, and who to ask for access.
 *
 * It says what is true now and nothing about what may be built later.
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
          <div>
            <div className="login-title">
              <span className="state state-awake" aria-hidden="true">
                <span className="lamp" />
              </span>
              Hello, {name}
            </div>
            <div className="login-sub">You are signed in to {place}</div>
          </div>
        </div>
        <div className="login-panel">
          <div className="stack">
            <p className="text-ink text-sm font-semibold">
              You do not have access to Studio.
            </p>
            <p className="text-ink-2 text-sm">
              To use Studio or the command line, ask an admin of {place} to
              give you access.
            </p>
            <div className="flex items-center justify-end pt-1">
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
