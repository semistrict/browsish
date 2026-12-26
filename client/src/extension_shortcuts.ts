// The keyboard shortcuts of the remote browser's extensions (their `commands`). The browser
// itself never sees them pressed: the client keeps Cmd/Ctrl combinations for itself and the
// device it runs on, so it looks them up here first, as Chrome does before its own shortcuts.

export interface ExtensionCommand {
  name: string;
  description: string;
  /** Registered with the OS, not the browser window. */
  global: boolean;
  /** Absent when no shortcut is assigned. */
  accelerator?: {
    shortcut: string;
    /** Windows virtual key code, as in `KeyboardEvent.keyCode`. */
    key_code: number;
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    command: boolean;
  };
}

type Keys = Pick<KeyboardEvent, "keyCode" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/** Whether `keys` are the command's shortcut. Cmd stands in for the remote browser's Ctrl. */
function isShortcut({ accelerator, global }: ExtensionCommand, keys: Keys): boolean {
  return (
    accelerator !== undefined &&
    !global &&
    accelerator.key_code === keys.keyCode &&
    (accelerator.ctrl || accelerator.command) === (keys.ctrlKey || keys.metaKey) &&
    accelerator.alt === keys.altKey &&
    accelerator.shift === keys.shiftKey
  );
}

/** The enabled extension, and its command, that `keys` are the shortcut of. */
export function findShortcut<E extends { enabled: boolean; commands?: ExtensionCommand[] }>(
  extensions: readonly E[],
  keys: Keys,
): { extension: E; command: ExtensionCommand } | null {
  for (const extension of extensions) {
    if (!extension.enabled) continue;
    const command = extension.commands?.find((c) => isShortcut(c, keys));
    if (command) return { extension, command };
  }
  return null;
}
