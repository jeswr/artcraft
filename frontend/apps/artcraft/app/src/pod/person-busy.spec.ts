// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.6
import { afterEach, expect, it } from "vitest";
import { personIsBusy } from "./person-busy";

afterEach(() => {
  document.body.innerHTML = "";
  window.dispatchEvent(new Event("pointerup"));
});

const add = (html: string) => {
  document.body.innerHTML = html;
  return document.body.firstElementChild as HTMLElement;
};

it("is busy while text is typed, which the board does not hold yet", () => {
  expect(personIsBusy()).toBe(false);
  const note = add("<textarea></textarea>");
  note.focus();
  expect(personIsBusy()).toBe(true);
  note.blur();
  expect(personIsBusy()).toBe(false);
});

it("is busy from the press of a drag to its end, wherever that is", () => {
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(personIsBusy()).toBe(true);
  window.dispatchEvent(new Event("pointercancel"));
  expect(personIsBusy()).toBe(false);
});

// A field that lost the focus as the drag began used to count as the window losing it, so the board under the drag could be replaced.
it("stays busy when a field loses the focus as a drag begins, until the window itself does", () => {
  const field = add("<textarea></textarea>");
  field.focus();
  field.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  field.blur();
  expect(personIsBusy()).toBe(true);
  window.dispatchEvent(new Event("blur"));
  expect(personIsBusy()).toBe(false);
});

it("is busy with a dialog open, and not with a focused button or the board's own popover", () => {
  add("<button>Fit</button>").focus();
  expect(personIsBusy()).toBe(false);
  add('<div role="dialog"></div>');
  expect(personIsBusy()).toBe(false);
  add('<div role="dialog" aria-modal="true"></div>');
  expect(personIsBusy()).toBe(true);
});
