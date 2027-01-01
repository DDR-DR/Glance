// macOS Option changes KeyboardEvent.key (e.g. C → ç, S → ß). The global
// shortcut plugin expects the key itself, independently of its modifiers.
const namedCodes = new Set([
  "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter",
  "Tab", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown",
  "Backquote", "Backslash", "BracketLeft", "BracketRight", "Comma", "Equal",
  "Minus", "Period", "Quote", "Semicolon", "Slash",
]);

function shortcutKey(event) {
  const code = event.code || "";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (namedCodes.has(code) || /^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (/^Numpad([0-9]|Add|Subtract|Multiply|Divide|Enter|Equal|Decimal)$/.test(code)) return code;
  // Some webviews omit code. Never store an Option character as an accelerator.
  if (event.key === " ") return "Space";
  if (namedCodes.has(event.key)) return event.key;
  if (/^[a-zA-Z0-9]$/.test(event.key)) return event.key.toUpperCase();
  return null;
}

export function recordShortcut(event, mac) {
  const key = shortcutKey(event);
  if (!key || event.repeat) return null;
  const parts = [];
  if (event.ctrlKey) parts.push(mac ? "Control" : "CommandOrControl");
  if (event.metaKey) parts.push(mac ? "Command" : "Super");
  if (event.altKey) parts.push(mac ? "Option" : "Alt");
  if (event.shiftKey) parts.push("Shift");
  return [...parts, key].join("+");
}

const macLabels = {
  CommandOrControl: "⌘ Command", Super: "⌘ Command", Command: "⌘ Command",
  Control: "⌃ Control", Ctrl: "⌃ Control", Alt: "⌥ Option", Option: "⌥ Option",
  Shift: "⇧ Shift",
};

export function shortcutLabels(shortcut, mac) {
  const labels = mac ? macLabels : { CommandOrControl: "Ctrl" };
  return shortcut.split("+").map(part => Object.hasOwn(labels, part) ? labels[part] : part);
}
