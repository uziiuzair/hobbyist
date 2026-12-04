import { useState, type SubmitEvent } from "react";
import * as api from "../api.js";
import { cn } from "../utils/cn.js";
import { CopyCode } from "../components/reusable/copy-code.js";
import { Button } from "../components/reusable/button.js";
import {
  readLoginMode,
  rememberLoginMode,
  type LoginMode,
} from "../lib/loginMode.js";

function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

// Two ways in, one page (ADR 0026).
//
// An account, first: an email and a password of a person's own, on a box
// where an admin has been created with `hobby auth admin create`.
//
// The box password, as the backup, one link away: one credential, no
// username (issue #123, ADR 0008). It is what every install had before
// accounts, and it keeps working.
//
// Both forms are always offered, on every box. The page never asks the
// daemon which kind of box it is, because that answer would tell a stranger
// whether accounts exist here (see lib/loginMode.ts), and both forms fail
// with the same words for the same reason.
export function Login({
  onLoggedIn,
  notice = null,
}: {
  onLoggedIn: () => void;
  // Why the login page is showing, when there is a reason worth stating
  // (a session that ended underneath the app, see auth-provider.tsx).
  notice?: string | null;
}) {
  const [mode, setMode] = useState<LoginMode>(() =>
    readLoginMode(browserStorage()),
  );
  const [email, setEmail] = useState<string>("");
  const [password, setPassword] = useState<string>("");

  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const ready =
    password.length > 0 && (mode === "box" || email.trim().length > 0);

  function switchTo(next: LoginMode): void {
    setMode(next);
    setPassword("");
    setError(null);
  }

  async function handleSubmit(
    event: SubmitEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (!ready || loading) return;

    setLoading(true);
    setError(null);

    try {
      if (mode === "box") {
        await api.login(password);
      } else {
        await api.signIn(email.trim(), password);
      }
      rememberLoginMode(browserStorage(), mode);

      onLoggedIn();
    } catch (err) {
      setError(
        err instanceof api.ApiError
          ? err.message
          : "could not reach the daemon",
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-wrap">
      <form
        className="login-card"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <div className="login-brand">
          <div>
            <div className="login-title">
              <span className="state state-awake" aria-hidden="true">
                <span className="lamp" />
              </span>
              Hobbyist Studio
            </div>
            <div className="login-sub">The panel on your machine</div>
          </div>
        </div>
        <div className="login-panel">
          <div className="stack">
            {notice !== null && (
              <div className="notice" role="status">
                {notice}
              </div>
            )}

            {mode === "account" && (
              <div className="field">
                <label htmlFor="email">Email</label>
                <input
                  id="email"
                  className="input"
                  type="email"
                  autoFocus
                  autoComplete="username"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
            )}

            <div className="field">
              <label htmlFor="password">
                {mode === "box" ? "Operator password" : "Password"}
              </label>
              <input
                id="password"
                className="input"
                type="password"
                autoFocus={mode === "box"}
                autoComplete="current-password"
                placeholder={
                  mode === "box"
                    ? "Enter the operator password"
                    : "Enter your password"
                }
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            {error !== null && <div className="error-text">{error}</div>}

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="small"
                className="-ml-2"
                onClick={() => switchTo(mode === "box" ? "account" : "box")}
              >
                {mode === "box"
                  ? "Sign in with an email"
                  : "Use the box password"}
              </Button>
              <Button
                type="submit"
                variant="primary"
                className="w-fit"
                disabled={loading || !ready}
              >
                {loading && <span className="spinner" />}
                {loading ? "Signing in" : "Sign in"}
              </Button>
            </div>
          </div>
        </div>

        {mode === "box" ? (
          <p className="login-note">
            Set on the box with <CopyCode>hobby studio passwd</CopyCode>. There
            is no username, no reset link and no recovery, on purpose.
          </p>
        ) : (
          <p className="login-note">
            Accounts are made on the box with{" "}
            <CopyCode>hobby auth admin create</CopyCode>. No mail is ever sent,
            so there is no reset link here either.
          </p>
        )}
      </form>
    </div>
  );
}
