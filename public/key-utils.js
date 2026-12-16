/*---------------------------------------------------------------------------------------------
 *  Carabiner - Simple Screen Capture and Remote Control App for Streaming Devices
 *
 *  Repository: https://github.com/lvcabral/carabiner
 *
 *  Copyright (c) 2024-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
// Keyboard helpers for the Display window (render.js). Loaded as a classic script before
// render.js (the global `KeyUtils`) and `require`d by the unit tests, so no DOM or Electron here.
const KeyUtils = {
  // Key-map lookup name for a keyboard event: `event.code` prefixed with the active modifier
  // (Shift, Control, Alt, then Meta; only the first one held is used). The key maps call the
  // Meta key "Command" on macOS.
  deviceKeyCode(event, isMac) {
    const code = event.code;
    if (event.shiftKey && !code.startsWith("Shift")) return "Shift+" + code;
    if (event.ctrlKey && !code.startsWith("Control")) return "Control+" + code;
    if (event.altKey && !code.startsWith("Alt")) return "Alt+" + code;
    if (event.metaKey && !code.startsWith("Meta")) return (isMac ? "Command+" : "Meta+") + code;
    return code;
  },

  // macOS doesn't deliver a keyup for a key pressed while Cmd is held, but does when Cmd is
  // released first (and that keyup no longer reports metaKey). A Command chord is therefore sent
  // as a single press, and this tracker remembers which keys were, so the keyup that may follow
  // is swallowed rather than sent as a stray release of the plain key.
  createChordTracker() {
    const codes = new Set();
    return {
      // Call on every keydown. A fresh press forgets a stale entry whose keyup never came.
      keyDown(code, isChord) {
        codes.delete(code);
        if (isChord) codes.add(code);
      },
      // Call on keyup: true if it belongs to a chord already sent as a single press.
      keyUp(code) {
        return codes.delete(code);
      },
      clear() {
        codes.clear();
      },
    };
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = KeyUtils;
