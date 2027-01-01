import test from "node:test";
import assert from "node:assert/strict";
import { recordShortcut, shortcutLabels } from "./shortcuts.mjs";

test("macOS 录制截图翻译与复制时保留 S 和 C，忽略 Option 产生的字符", () => {
  for (const [key, code, expected] of [["ß", "KeyS", "S"], ["ç", "KeyC", "C"], ["Ç", "KeyC", "C"]]) {
    assert.equal(recordShortcut({ key, code, metaKey: true, altKey: true }, true),
      "Command+Option+" + expected);
  }
});

test("macOS 的 Control 与 Command 是不同的按键", () => {
  const s = { code: "KeyS", ctrlKey: true, altKey: true };
  assert.equal(recordShortcut(s, true), "Control+Option+S");
  assert.equal(recordShortcut({ ...s, metaKey: true }, true), "Control+Command+Option+S");
  assert.deepEqual(shortcutLabels("Control+Option+S", true), ["⌃ Control", "⌥ Option", "S"]);
  for (const shortcut of ["CommandOrControl+Alt+S", "Super+Alt+S", "Command+Option+S"]) {
    assert.deepEqual(shortcutLabels(shortcut, true), ["⌘ Command", "⌥ Option", "S"]);
  }
});

test("未识别的特殊字符、单独的修饰键和重复按键不会覆盖快捷键", () => {
  for (const event of [{ key: "ç" }, { key: "Alt", code: "AltLeft" },
    { key: "Escape", code: "Escape" }, { key: "s", code: "KeyS", repeat: true }]) {
    assert.equal(recordShortcut(event, true), null);
  }
});

test("数字、符号和回车使用可解析的按键名称", () => {
  assert.equal(recordShortcut({ key: "¡", code: "Digit1", altKey: true }, true), "Option+1");
  assert.equal(recordShortcut({ key: "+", code: "Equal", shiftKey: true }, true), "Shift+Equal");
  assert.equal(recordShortcut({ key: "Enter", code: "Enter", metaKey: true }, true), "Command+Enter");
});

test("Windows 和 Linux 保留 Ctrl 快捷键", () => {
  const shortcut = recordShortcut({ key: "x", code: "KeyX", ctrlKey: true, shiftKey: true }, false);
  assert.equal(shortcut, "CommandOrControl+Shift+X");
  assert.deepEqual(shortcutLabels(shortcut, false), ["Ctrl", "Shift", "X"]);
});
