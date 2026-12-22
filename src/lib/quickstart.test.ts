import { describe, expect, it } from "vitest";
import {
  formatDuration, isSafeUrl, parseChecklist, parseDuration, parseInstructions, parseVideoUrl, slugify, summarizeProgress, WatchTracker,
  type OnboardingStep, type StepProgress,
} from "./quickstart";

const step = (id: string) => ({ id, step_key: id } as OnboardingStep);
const prog = (step_id: string, done: boolean): StepProgress =>
  ({ step_id, checked_items: [], video_percent: 0, completed_at: done ? "2026-01-01" : null, completed_via: null });

describe("summarizeProgress", () => {
  const steps = ["a", "b", "c"].map(step);
  it("counts only completed steps that are still in the guide", () => {
    const s = summarizeProgress(steps, [prog("a", true), prog("b", false), prog("gone", true)]);
    expect(s).toMatchObject({ completed: 1, total: 3, percent: 33, finished: false });
    expect(s.current?.id).toBe("b");
  });
  it("finishes only when every step is done, and never with no steps", () => {
    expect(summarizeProgress(steps, steps.map((x) => prog(x.id, true)))).toMatchObject({ percent: 100, finished: true, current: null });
    expect(summarizeProgress([], [])).toMatchObject({ percent: 0, finished: false });
  });
});

describe("parseVideoUrl", () => {
  it("recognises files, YouTube and Vimeo", () => {
    expect(parseVideoUrl("/videos/a.mp4")).toEqual({ kind: "file", url: "/videos/a.mp4" });
    expect(parseVideoUrl(" https://cdn.test/a.mp4?x=1 ")?.kind).toBe("file");
    for (const u of ["https://youtu.be/abcdefghijk?t=3", "https://www.youtube.com/watch?v=abcdefghijk&x=1", "https://m.youtube.com/shorts/abcdefghijk", "https://www.youtube.com/embed/abcdefghijk"])
      expect(parseVideoUrl(u)).toMatchObject({ kind: "youtube", id: "abcdefghijk" });
    expect(parseVideoUrl("https://vimeo.com/123456")).toMatchObject({ kind: "vimeo", id: "123456" });
    expect((parseVideoUrl("https://vimeo.com/123456/ab12cd") as { embedUrl: string }).embedUrl).toContain("h=ab12cd");
  });
  it("refuses unsafe or unusable addresses", () => {
    for (const u of [null, "", "javascript:alert(1)", "http://a.test/v.mp4", "//a.test/v.mp4", "/\\a.test", "https://youtube.com/@channel", "https://vimeo.com/about"])
      expect(parseVideoUrl(u)).toBeNull();
  });
});

describe("WatchTracker", () => {
  const play = (t: WatchTracker, from: number, to: number) => { for (let p = from; p <= to; p += 0.25) t.update(p); };
  it("reaches 100% by playing and ignores jumps", () => {
    const full = new WatchTracker(); play(full, 0, 60.3);
    expect(full.percent(60.3)).toBe(100);
    const skipped = new WatchTracker(); play(skipped, 0, 3); skipped.seek(); play(skipped, 55, 60.3);
    expect(skipped.percent(60.3)).toBeLessThan(20);
    const jumped = new WatchTracker(); play(jumped, 0, 3); jumped.update(58); // no seek event
    expect(jumped.percent(60)).toBeLessThan(10);
  });
  it("does not count a replayed part twice, and copes with no duration", () => {
    const t = new WatchTracker(); play(t, 0, 10); t.seek(); play(t, 0, 10);
    expect(t.percent(60)).toBeLessThan(20);
    expect(t.percent(NaN)).toBe(0);
  });
});

it("durations", () => {
  expect(formatDuration(60)).toBe("1:00");
  expect(formatDuration(3725)).toBe("1:02:05");
  expect(formatDuration(null)).toBe("");
  expect(parseDuration("1:02:05")).toBe(3725);
  expect(parseDuration("")).toBeNull();
  for (const bad of ["90", "1:75", "abc", "0:00"]) expect(parseDuration(bad)).toBeUndefined();
});

it("drops malformed content and unsafe links", () => {
  expect(parseInstructions([{ title: "A", detail: "b", link: "javascript:x" }, { detail: "no title" }, null, 3])).toEqual([{ title: "A", detail: "b" }]);
  expect(parseInstructions("x")).toEqual([]);
  expect(parseChecklist([{ id: "a", label: "A" }, { id: "b" }])).toEqual([{ id: "a", label: "A" }]);
  expect(isSafeUrl("/settings")).toBe(true);
  expect(slugify("  Réview & Close the Month! ")).toBe("re-view-close-the-month");
});
