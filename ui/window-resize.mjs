export function settingsWindowTarget(current, required, added, openedHeight) {
  if (required > 0) return required > current ? required : null;
  if (added <= 0) return null;

  let target = current - added;
  // Resize requests and WebView measurements can round differently at
  // fractional DPI. Snap back when the size only differs by that roundoff.
  if (Math.abs(target - openedHeight) <= 2) target = openedHeight;
  return target > 0 && target < current ? target : null;
}
