import assert from "node:assert/strict";
import test from "node:test";
import { findShortcut } from "../src/extension_shortcuts.ts";

const autofill = {
  name: "autofill_login",
  description: "",
  global: false,
  accelerator: { shortcut: "Ctrl+Shift+L", key_code: 76, ctrl: true, alt: false, shift: true, command: false },
};
const vault = { id: "vault", enabled: true, commands: [{ name: "lock", description: "", global: false }, autofill] };
const press = (keys) => ({ keyCode: 76, ctrlKey: false, metaKey: false, altKey: false, shiftKey: true, ...keys });
const found = (extensions, keys) => findShortcut(extensions, press(keys))?.command.name ?? null;

test("a shortcut finds its extension's command, with Ctrl or Cmd", () => {
  assert.equal(found([vault], { ctrlKey: true }), "autofill_login");
  assert.equal(found([vault], { metaKey: true }), "autofill_login");
  assert.equal(findShortcut([vault], press({ ctrlKey: true })).extension, vault);
});

test("other combinations stay the client's and the page's", () => {
  assert.equal(found([vault], { ctrlKey: true, shiftKey: false }), null, "Ctrl+L is the address bar");
  assert.equal(found([vault], { ctrlKey: true, altKey: true }), null);
  assert.equal(found([vault], { ctrlKey: true, keyCode: 75 }), null);
  assert.equal(found([vault], {}), null, "typing a capital L");
});

test("disabled extensions, OS-wide commands and extensions without commands are passed over", () => {
  assert.equal(found([{ ...vault, enabled: false }], { ctrlKey: true }), null);
  assert.equal(found([{ ...vault, commands: [{ ...autofill, global: true }] }], { ctrlKey: true }), null);
  assert.equal(found([{ id: "plain", enabled: true }, vault], { ctrlKey: true }), "autofill_login");
});
