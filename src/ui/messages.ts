import { GitError } from "../git/GitError";
import type { LocateFailure } from "../git/locateRepo";
import { fileKind } from "../render/registry";

/** The heading shown in the Time Machine tab above `describeLocateError`. */
export function locateErrorTitle(r: LocateFailure): string {
  return r.reason === "mobile" ? `Time Machine isn't available on ${r.device}` : "Git Time Machine can't read history yet";
}

export function describeLocateError(r: LocateFailure): string {
  if (r.reason === "mobile") {
    return "Time Machine reads your vault's Git history with the git program, which runs only on a Mac or PC. Open this vault there to use it.";
  }
  if (r.reason === "no-git") {
    return `Git Time Machine couldn't find the git program. Tried: ${r.tried.join(", ")}. Set its location in Settings → Git Time Machine.`;
  }
  return `No Git repository found at ${r.searched}. Git Time Machine reads the history that Obsidian Git creates: set up Obsidian Git, or set the repository path in Settings → Git Time Machine.`;
}

/**
 * What the ribbon icon and the command say instead of opening the Time Machine tab for `path` (the active file,
 * or null), or null when the tab can open. On a phone or tablet the answer is never "open a note first": it
 * would send the user to do something that cannot help.
 */
export function cannotOpenNotice(path: string | null, unavailable: LocateFailure | null): string | null {
  if (path !== null && fileKind(path) !== "unsupported") return null;
  if (unavailable) return `${locateErrorTitle(unavailable)}. ${describeLocateError(unavailable)}`;
  return path === null ? "Open a note first, then open Time Machine." : "Time Machine can't show this file type yet.";
}

export function describeError(e: unknown): string {
  if (e instanceof GitError && e.isLockError) return "Git is busy — Obsidian Git may be committing right now.";
  return e instanceof Error ? e.message : String(e);
}
