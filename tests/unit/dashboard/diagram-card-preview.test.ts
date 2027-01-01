// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { isTallPreviewSvg } from "@/components/DiagramCard";

describe("isTallPreviewSvg", () => {
  it("flags vertical diagrams that would shrink to a strip in the preview box", () => {
    expect(isTallPreviewSvg('<svg viewBox="0 0 87.5625 486"></svg>')).toBe(true);
    expect(isTallPreviewSvg('<svg viewBox="0 0 116.046875 360"></svg>')).toBe(true);
    expect(isTallPreviewSvg('<svg viewBox="0 0 147.265625 390"></svg>')).toBe(true);
  });

  it("keeps compact and wide diagrams in fit mode", () => {
    expect(isTallPreviewSvg('<svg viewBox="0 0 109.796875 174"></svg>')).toBe(false);
    expect(isTallPreviewSvg('<svg viewBox="-50 -10 450 351"></svg>')).toBe(false);
    expect(isTallPreviewSvg('<svg viewBox="0 0 551.6875 450"></svg>')).toBe(false);
  });

  it("falls back to fit mode when the viewBox is missing or invalid", () => {
    expect(isTallPreviewSvg("<svg></svg>")).toBe(false);
    expect(isTallPreviewSvg('<svg viewBox="0 0 100"></svg>')).toBe(false);
    expect(isTallPreviewSvg('<svg viewBox="0 0 0 400"></svg>')).toBe(false);
    expect(isTallPreviewSvg('<svg viewBox="0 0 100 0"></svg>')).toBe(false);
  });
});
