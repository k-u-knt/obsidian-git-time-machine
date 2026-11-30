import { describe, expect, it } from "vitest";
import { markdownProtector } from "../../src/diff/markdownTokens";

describe("markdownProtector on pathological lines", () => {
  // Each of these used to make the ATOMIC regex backtrack quadratically, freezing Obsidian on a diff.
  const cases: [string, string][] = [
    ["a run of <", "<".repeat(200_000)],
    ["a run of [", "[".repeat(200_000)],
    ["a run of [[", "!".repeat(1) + "[[".repeat(100_000)],
    ["a run of [a](", "[a](".repeat(50_000)],
  ];
  for (const [name, line] of cases) {
    it(`protects ${name} (200k chars) quickly and round-trips it`, () => {
      const { protect, restore } = markdownProtector();
      const t0 = performance.now();
      const p = protect(line);
      const elapsed = performance.now() - t0;
      expect(restore(p)).toBe(line);
      expect(elapsed).toBeLessThan(500);
    });
  }

  it("still keeps HTML tags, wikilinks, links and footnotes whole", () => {
    const { protect } = markdownProtector();
    const p = protect("a <b>x</b> [[Note|alias]] [t](http://x.y) [^1] z");
    expect(p).toBe("a \ue000x\ue001 \ue002 \ue003 \ue004 z");
  });
});

// A #tag counts only when it is not glued to a word or to another "#". The rule is written without a regex
// lookbehind, which iOS before 16.4 cannot parse (the whole plugin would fail to load there).
describe("markdownProtector on #tags", () => {
  const protect = (s: string) => markdownProtector().protect(s);

  it("keeps a tag whole at the start of the text and after a space", () => {
    expect(protect("#start then #nested/tag-1 end")).toBe("\ue000 then \ue001 end");
  });
  it("leaves a # glued to a word or to another # as ordinary text", () => {
    expect(protect("a#b c##d issue#12")).toBe("a#b c##d issue#12");
  });
  it("keeps a tag that directly follows another protected run", () => {
    expect(protect("**bold**#tag")).toBe("\ue000\ue001");
  });
  it("still protects a construct that starts inside a rejected tag", () => {
    expect(protect("x#a__b__")).toBe("x#a\ue000");
  });
  it("handles a long run of rejected tags quickly and round-trips it", () => {
    const line = "x" + "#a".repeat(100_000);
    const { protect, restore } = markdownProtector();
    const t0 = performance.now();
    const p = protect(line);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(restore(p)).toBe(line);
  });
});
