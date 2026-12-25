// AUTHORED-BY Claude Opus 5.6
/**
 * Whether the person is in the middle of something that the board library does not hold yet: text
 * being typed (a note is stored when it is finished), a drag, or an open dialog about the board.
 */
export function personIsBusy(): boolean {
  if (pressed) return true;
  const active = document.activeElement;
  if (active instanceof HTMLElement && (active.isContentEditable || active.matches("input:not([type=checkbox], [type=radio], [type=range], [type=button]), textarea, select"))) return true;
  return document.querySelector('[role="dialog"][aria-modal="true"], [role="dialog"][data-state="open"]') !== null;
}

let pressed = false;
if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", () => (pressed = true), true);
  for (const end of ["pointerup", "pointercancel", "dragend"]) window.addEventListener(end, () => (pressed = false), true);
  // The window's own: a field that loses the focus as a drag begins sends one through here too.
  window.addEventListener("blur", (event) => void (event.target instanceof Node || (pressed = false)), true);
}
