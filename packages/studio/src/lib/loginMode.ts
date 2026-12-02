// Which of the two sign-in forms the login page opens on.
//
// The page cannot ask the daemon which kind of box this is: that answer
// would tell a stranger whether the box has accounts, and the daemon keeps
// every unauthenticated answer the same on both kinds of box (ADR 0008's
// rule, carried into ADR 0026). So the page opens on the box password, which
// is what every existing install expects to see, and remembers per browser
// when someone last signed in with an account instead.
//
// Storage is passed in so this is testable without a browser, and every
// access is wrapped: private windows and blocked site data make
// localStorage throw, and a login page must still render.

export type LoginMode = "box" | "account";

const KEY = "hobby.studio.loginMode";

export interface ModeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readLoginMode(storage: ModeStorage | undefined): LoginMode {
  try {
    return storage?.getItem(KEY) === "account" ? "account" : "box";
  } catch {
    return "box";
  }
}

export function rememberLoginMode(
  storage: ModeStorage | undefined,
  mode: LoginMode,
): void {
  try {
    storage?.setItem(KEY, mode);
  } catch {
    // Not remembered. The page still works, it just opens on the default.
  }
}
