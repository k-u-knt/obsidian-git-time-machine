import type { PlatformPath } from "path";
import { GitRunner } from "./GitRunner";
import { loadNode } from "./node";

export interface ObsidianGitSettings {
  basePath?: string;
  gitPath?: string;
}

export interface LocateInput {
  vaultBasePath: string;
  repoPathSetting: string;
  gitPathSetting: string;
  obsidianGit: ObsidianGitSettings | null;
  /** Defaults to DEFAULT_GIT_CANDIDATES; tests override it. */
  fallbackCandidates?: string[];
}

export type LocateResult =
  | { ok: true; git: GitRunner; repoRoot: string; paths: PathMapper }
  | { ok: false; reason: "no-git"; tried: string[] }
  | { ok: false; reason: "no-repo"; searched: string }
  /** A phone or tablet: there is no git program to run. `device` is the name shown to the user. */
  | { ok: false; reason: "mobile"; device: string };

export type LocateFailure = Extract<LocateResult, { ok: false }>;

/** Obsidian started from the Dock does not get the shell PATH, so well-known locations are tried too. */
export const DEFAULT_GIT_CANDIDATES = ["git", "/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"];

/**
 * Maps between vault-relative paths (Obsidian) and repo-relative paths (git). Both use "/".
 * Node's `path` module is handed in by locateRepo(): it exists only on a desktop (see loadNode).
 */
export class PathMapper {
  constructor(
    readonly vaultRoot: string,
    readonly repoRoot: string,
    private readonly path: PlatformPath,
  ) {}

  toRepo(vaultPath: string): string | null {
    return this.inside(this.path.relative(this.repoRoot, this.path.join(this.vaultRoot, vaultPath)));
  }

  toVault(repoPath: string): string | null {
    return this.inside(this.path.relative(this.vaultRoot, this.path.join(this.repoRoot, repoPath)));
  }

  private inside(rel: string): string | null {
    const { sep } = this.path;
    if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || this.path.isAbsolute(rel)) return null;
    return rel.split(sep).join("/");
  }
}

export async function findGit(candidates: string[]): Promise<string | null> {
  for (const c of candidates) {
    try {
      await new GitRunner(c, "/").text(["--version"]);
      return c;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export async function locateRepo(input: LocateInput): Promise<LocateResult> {
  const candidates = [
    ...new Set(
      [input.gitPathSetting, input.obsidianGit?.gitPath ?? "", ...(input.fallbackCandidates ?? DEFAULT_GIT_CANDIDATES)].filter(
        (c) => c.trim() !== "",
      ),
    ),
  ];
  const gitPath = await findGit(candidates);
  if (!gitPath) return { ok: false, reason: "no-git", tried: candidates };

  const { realpath, path } = await loadNode();
  const vaultRoot = await realpath(input.vaultBasePath);
  const relStart = input.repoPathSetting.trim() || input.obsidianGit?.basePath?.trim() || "";
  const start = path.resolve(vaultRoot, relStart);
  let repoRoot: string;
  try {
    const top = await new GitRunner(gitPath, start).text(["rev-parse", "--show-toplevel"]);
    repoRoot = await realpath(top.trim());
  } catch {
    return { ok: false, reason: "no-repo", searched: start };
  }
  return { ok: true, git: new GitRunner(gitPath, repoRoot), repoRoot, paths: new PathMapper(vaultRoot, repoRoot, path) };
}
