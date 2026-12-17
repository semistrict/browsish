import { describe, expect, it } from "vitest";
import { cursorGlideDurationMs, cursorGlideEase } from "../src/page/page-indicator";

describe("ghost cursor glide motion", () => {
  it("starts at rest, overshoots the target slightly, and lands exactly on it", () => {
    expect(cursorGlideEase(0)).toBe(0);
    expect(cursorGlideEase(1)).toBe(1);
    // Slow start like a real hand picking up the mouse.
    expect(cursorGlideEase(0.05)).toBeLessThan(0.05);

    const samples = Array.from({ length: 101 }, (_, i) => cursorGlideEase(i / 100));
    const peak = Math.max(...samples);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(1.04);
  });

  it("scales glide duration with distance within readable bounds", () => {
    expect(cursorGlideDurationMs(0)).toBe(280);
    expect(cursorGlideDurationMs(300)).toBeGreaterThan(cursorGlideDurationMs(100));
    expect(cursorGlideDurationMs(5_000)).toBe(680);
  });
});
