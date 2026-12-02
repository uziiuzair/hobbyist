// The one place ErrorCode maps to a process exit code. Deliberately a
// Record<ErrorCode, number>, not a switch with a default: TypeScript rejects
// this file at compile time if @hobby.sh/core ever adds an ErrorCode without
// a mapping here, which is exactly the "no default you did not think about"
// requirement from the task brief.
//
// The six codes scripts can trust, per the brief:
//   0 success, 1 operation failed, 2 usage, 3 not found, 4 conflict,
//   5 daemon unreachable.
// 0 is never produced from an ErrorCode (every ErrorCode is, by definition,
// a failure); 5 is never produced here either, since "daemon unreachable" is
// a client-side condition (the socket refused or does not exist), not
// something the daemon itself ever returns as an ErrorCode. See
// DaemonUnreachableError in client.ts and its handling in main.ts.

import type { ErrorCode } from '@hobby.sh/core'

export const EXIT_SUCCESS = 0
export const EXIT_OPERATION_FAILED = 1
export const EXIT_USAGE = 2
export const EXIT_NOT_FOUND = 3
export const EXIT_CONFLICT = 4
export const EXIT_DAEMON_UNREACHABLE = 5
// `hobby update --check` only: a newer release exists. Not an error, but
// distinct from 0 so a script can tell "update available" from "current"
// without parsing the output (issue #136).
export const EXIT_UPDATE_AVAILABLE = 6
// A command that is planned and listed in `hobby --help`, and not built yet.
// Its own code rather than 1 or 2: nothing failed and nothing was mistyped,
// and a script must be able to tell "not there yet" from both. Never 0, so a
// stub can never be mistaken for a command that worked.
export const EXIT_NOT_BUILT = 7

const EXIT_CODE_BY_ERROR: Record<ErrorCode, number> = {
  // The two "no such thing" codes. Both are, by name, exactly what exit 3
  // means.
  project_not_found: EXIT_NOT_FOUND,
  resource_not_found: EXIT_NOT_FOUND,
  // A route that does not exist (issue #117). Only ever seen when the CLI
  // and the daemon disagree about the API, which is exactly "no such
  // thing" from a script's point of view.
  not_found: EXIT_NOT_FOUND,

  // The two "that name/state is already taken" codes.
  name_taken: EXIT_CONFLICT,
  conflict: EXIT_CONFLICT,

  // Bad input from the human at the keyboard: a malformed name, or a target
  // that does not resolve to exactly one resource without the caller
  // disambiguating it. Both are things a script or a human can fix by
  // typing something different, which is what exit 2 promises.
  invalid_name: EXIT_USAGE,
  ambiguous_target: EXIT_USAGE,
  usage: EXIT_USAGE,

  // The user's own Dockerfile or wrangler manifest did not build. That is
  // something they can fix by typing something different, in a file rather
  // than on the command line, so it belongs with the other exit 2 codes
  // rather than with "the daemon tried and failed".
  build_failed: EXIT_USAGE,

  // Everything below is "the daemon tried and the operation did not
  // succeed," which is exit 1's whole job. None of these are "you typed it
  // wrong" (that's 2), "it doesn't exist" (3), "it's already there" (4), or
  // "I couldn't reach the daemon at all" (5, which never comes from an
  // ErrorCode in the first place, see the file comment above).
  runtime_unavailable: EXIT_OPERATION_FAILED,
  wake_failed: EXIT_OPERATION_FAILED,
  wake_timeout: EXIT_OPERATION_FAILED,
  not_ready: EXIT_OPERATION_FAILED,
  // No auth model exists yet in M1 (docs/cli/CLAUDE.md: the unix socket's
  // filesystem permissions are the whole authentication story), so
  // `unauthorized` has no dedicated exit code carved out for it either;
  // "operation failed" is the closest honest bucket until Studio's operator
  // credential (M4) gives this code a real meaning worth a code of its own.
  unauthorized: EXIT_OPERATION_FAILED,
  // Signed in and not allowed (ADR 0026). The same bucket as `unauthorized`:
  // the operation did not happen, and nothing typed was wrong.
  forbidden: EXIT_OPERATION_FAILED,
  // Inside a login backoff window (issue #117). Nothing the user typed is
  // wrong and nothing is missing; the operation did not happen and will
  // once the window passes, so this is exit 1 rather than a seventh code
  // scripts would have to learn.
  too_many_attempts: EXIT_OPERATION_FAILED,
  // The filesystem under HOBBY_HOME is full (issue #139). The daemon tried,
  // cleaned up, and could not finish: exit 1.
  disk_full: EXIT_OPERATION_FAILED,
  // A resource row naming a kind this daemon has no handler for. The user
  // did nothing wrong and the thing exists, so neither 2 nor 3 fits: the
  // daemon simply cannot act on it.
  unknown_kind: EXIT_OPERATION_FAILED,
  internal: EXIT_OPERATION_FAILED,
}

export function exitCodeForError(code: ErrorCode): number {
  return EXIT_CODE_BY_ERROR[code]
}
