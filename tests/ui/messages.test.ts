import { describe, expect, it } from "vitest";
import { cannotOpenNotice, describeLocateError, locateErrorTitle } from "../../src/ui/messages";

describe("locate error messages", () => {
  it("says where Time Machine works when opened on a mobile device", () => {
    const r = { ok: false, reason: "mobile", device: "iPad" } as const;
    expect(locateErrorTitle(r)).toBe("Time Machine isn't available on iPad");
    expect(describeLocateError(r)).toBe("Time Machine reads your vault's Git history with the git program, which runs only on a Mac or PC. Open this vault there to use it.");
  });
  it("keeps the desktop title and messages", () => {
    expect(locateErrorTitle({ ok: false, reason: "no-git", tried: ["git"] })).toBe("Git Time Machine can't read history yet");
    expect(describeLocateError({ ok: false, reason: "no-git", tried: ["git"] })).toContain("couldn't find the git program");
    expect(describeLocateError({ ok: false, reason: "no-repo", searched: "/v" })).toContain("No Git repository found at /v");
  });
});

// What the ribbon icon and the command say when they cannot open the Time Machine tab.
describe("cannotOpenNotice", () => {
  const onIpad = { ok: false, reason: "mobile", device: "iPad" } as const;
  const unavailable = "Time Machine isn't available on iPad. Time Machine reads your vault's Git history with the git program, which runs only on a Mac or PC. Open this vault there to use it.";

  it("lets the tab open for a note, on a desktop and on mobile", () => {
    expect(cannotOpenNotice("a/note.md", null)).toBeNull();
    expect(cannotOpenNotice("a/note.md", onIpad)).toBeNull();
  });
  it("asks for a note on a desktop when none is open", () => {
    expect(cannotOpenNotice(null, null)).toBe("Open a note first, then open Time Machine.");
  });
  it("names the unsupported file type on a desktop", () => {
    expect(cannotOpenNotice("a/photo.png", null)).toBe("Time Machine can't show this file type yet.");
  });
  it("on mobile says that Time Machine is unavailable instead of asking for a note", () => {
    expect(cannotOpenNotice(null, onIpad)).toBe(unavailable);
    expect(cannotOpenNotice("a/photo.png", onIpad)).toBe(unavailable);
  });
});
