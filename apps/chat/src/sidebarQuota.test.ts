import { expect, it } from "vitest";
import { sidebarQuota } from "../../../packages/shared/src/usageDisplay.ts";

import { compactQuota, modelWindows, quotaLabel, ringColor } from "./quotaDisplay.ts";

const weekly = { label: "Weekly" };

it.each([
  "5h",
  "Session · Claude",
  "Gemini Models · Five Hour Limit Remaining · 5h",
  "Five-hour limit",
])("prefers the first %s window without reordering the dialog", (label) => {
  const first = { label, remainingPercent: 0 };
  const windows = [weekly, first, { label: "Other · 5h" }];
  expect(sidebarQuota(windows)).toBe(first);
  expect(windows[0]).toBe(weekly);
});

it("falls back to weekly only when no other quota window is available", () => {
  const daily = { label: "Daily" };
  expect(sidebarQuota([weekly, daily])).toBe(daily);
  expect(sidebarQuota([weekly])).toBe(weekly);
  expect(sidebarQuota([{ label: "Credits" }, weekly])).toBe(weekly);
  expect(sidebarQuota([])).toBeUndefined();
});

it("uses the active Antigravity model group for short and weekly windows", () => {
  const windows = [
    { label: "Gemini Models · Weekly Limit Remaining · weekly" },
    { label: "Gemini Models · Five Hour Limit Remaining · 5h", remainingPercent: 83.62 },
    { label: "Claude and GPT models · Weekly Limit Remaining · weekly" },
    { label: "Claude and GPT models · Five Hour Limit Remaining · 5h", remainingPercent: 12 },
  ];
  const usage = {
    provider: "antigravity",
    windows,
    recordedTotals: {},
    observedAt: "",
    supported: true,
    message: null,
    source: "cached",
  } as const;
  for (const model of ["", "gemini-3", "default"])
    expect(sidebarQuota(modelWindows(usage, model))).toBe(windows[1]);
  for (const model of ["claude-opus", "GPT-5"])
    expect(sidebarQuota(modelWindows(usage, model))).toBe(windows[3]);
  expect(modelWindows({ ...usage, windows: windows.slice(0, 2) }, "gpt")).toEqual([]);
  expect(windows.map((w) => quotaLabel(w.label))).toEqual([
    "Gemini · Weekly",
    "Gemini · 5h",
    "Claude & GPT · Weekly",
    "Claude & GPT · 5h",
  ]);
  const sanitized = windows.map((w) => ({ ...w, label: w.label.replace(" · ", "  ") }));
  expect(
    modelWindows({ ...usage, windows: sanitized }, "").map((w) => quotaLabel(w.label)),
  ).toEqual(["Gemini · Weekly", "Gemini · 5h"]);
  expect(compactQuota(windows[1]!)).toBe("84% left");
});
it("colors rings from the precise quota before rounding", () => {
  expect(ringColor(25)).toBe("");
  expect(ringColor(24.99)).toContain("amber");
  expect(ringColor(10)).toContain("amber");
  expect(ringColor(9.99)).toContain("red");
});
