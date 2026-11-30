/** A failed run of the git program. Kept apart from GitRunner so that code shared with mobile can name it without loading Node. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly stderr: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "GitError";
  }

  get isLockError(): boolean {
    return /\.lock\b|could not lock|unable to create .*lock/i.test(this.stderr);
  }
}
