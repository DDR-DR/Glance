import { test } from "node:test";
import assert from "node:assert/strict";
import { settingsWindowTarget } from "./window-resize.mjs";

test("设置面板只在内容放不下时增高窗口", () => {
  assert.equal(settingsWindowTarget(400, 550, 0, 0), 550);
  assert.equal(settingsWindowTarget(550, 550, 150, 400), null);
  assert.equal(settingsWindowTarget(900, 550, 0, 0), null);
});

test("关闭时只归还设置面板增加的高度", () => {
  assert.equal(settingsWindowTarget(900, 0, 150, 400), 750);
  assert.equal(settingsWindowTarget(900, 0, 0, 0), null);
});

test("分数缩放下关闭面板时消除往返尺寸误差", () => {
  assert.equal(settingsWindowTarget(552, 0, 150, 400), 400);
});
