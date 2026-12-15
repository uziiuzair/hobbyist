/**
 * Set a password from a one-time link
 *
 * Where a link an admin handed over lands: #/set-password/<token>. The token
 * is after the "#", so the browser never sends it to the daemon as part of a
 * page request. It is sent once, in the body of the request this form makes.
 *
 * Setting a password does not sign anyone in. The person goes on to the
 * sign-in page, so a link that leaked gives whoever used it no session, and
 * the real person finds out when their link does not work.
 */

import { useState, type SubmitEvent } from "react";
import * as api from "../api.js";
import { cn } from "../utils/cn.js";
import { Button } from "../components/reusable/button.js";

const MIN_PASSWORD_LENGTH = 12;

export function SetPassword({
  token,
  onDone,
}: {
  token: string;
  onDone: () => void;
}) {
  const [password, setPassword] = useState<string>("");
  const [again, setAgain] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<boolean>(false);

  const tooShort = password.length > 0 && password.length < MIN_PASSWORD_LENGTH;
  const mismatch = again.length > 0 && again !== password;
  const ready =
    password.length >= MIN_PASSWORD_LENGTH && again === password && !loading;

  async function handleSubmit(
    event: SubmitEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (!ready) return;
    setLoading(true);
    setError(null);
    try {
      await api.setPasswordFromLink(token, password);
      setDone(true);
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
              Choose your password
            </div>
            <div className="login-sub">Then sign in with your email</div>
          </div>
        </div>
        <div className="login-panel">
          {done ? (
            <div className="stack">
              <div className="notice" role="status">
                Your password is set. This link will not work again.
              </div>
              <div className="flex items-center justify-end pt-1">
                <Button type="button" variant="primary" onClick={onDone}>
                  Go to sign in
                </Button>
              </div>
            </div>
          ) : (
            <div className="stack">
              <div className="field">
                <label htmlFor="new-password">Password</label>
                <input
                  id="new-password"
                  className="input"
                  type="password"
                  autoFocus
                  autoComplete="new-password"
                  placeholder={`${MIN_PASSWORD_LENGTH} characters or more`}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="new-password-again">Once more</label>
                <input
                  id="new-password-again"
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={again}
                  onChange={(event) => setAgain(event.target.value)}
                />
              </div>
              {tooShort && (
                <div className="error-text">
                  A password needs at least {MIN_PASSWORD_LENGTH} characters.
                  A few words in a row is fine.
                </div>
              )}
              {mismatch && !tooShort && (
                <div className="error-text">Those two do not match yet.</div>
              )}
              {error !== null && <div className="error-text">{error}</div>}
              <div className="flex items-center justify-end pt-1">
                <Button type="submit" variant="primary" disabled={!ready}>
                  {loading && <span className="spinner" />}
                  {loading ? "Saving" : "Set password"}
                </Button>
              </div>
            </div>
          )}
        </div>
        <p className="login-note">
          This link works once. If it has been used or has expired, ask the
          person who gave it to you for a new one.
        </p>
      </form>
    </div>
  );
}
