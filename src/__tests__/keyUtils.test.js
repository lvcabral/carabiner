import KeyUtils from "../../public/key-utils";

const ev = (code, mods = {}) => ({
  code,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe("KeyUtils.deviceKeyCode", () => {
  it("returns the plain code with no modifier", () => {
    expect(KeyUtils.deviceKeyCode(ev("Digit8"), true)).toBe("Digit8");
  });

  it("calls the Meta key 'Command' on macOS (the name the key maps use)", () => {
    expect(KeyUtils.deviceKeyCode(ev("Digit8", { metaKey: true }), true)).toBe("Command+Digit8");
    expect(KeyUtils.deviceKeyCode(ev("Enter", { metaKey: true }), true)).toBe("Command+Enter");
  });

  it("keeps 'Meta' elsewhere", () => {
    expect(KeyUtils.deviceKeyCode(ev("Digit8", { metaKey: true }), false)).toBe("Meta+Digit8");
  });

  it("uses Control and Alt prefixes", () => {
    expect(KeyUtils.deviceKeyCode(ev("Digit8", { ctrlKey: true }), false)).toBe("Control+Digit8");
    expect(KeyUtils.deviceKeyCode(ev("KeyA", { altKey: true }), true)).toBe("Alt+KeyA");
  });

  it("only uses the first modifier held (Shift, Control, Alt, then Meta)", () => {
    expect(KeyUtils.deviceKeyCode(ev("KeyA", { shiftKey: true, metaKey: true }), true)).toBe(
      "Shift+KeyA"
    );
    expect(KeyUtils.deviceKeyCode(ev("KeyA", { ctrlKey: true, metaKey: true }), true)).toBe(
      "Control+KeyA"
    );
  });

  it("does not prefix a modifier key with itself", () => {
    expect(KeyUtils.deviceKeyCode(ev("MetaLeft", { metaKey: true }), true)).toBe("MetaLeft");
    expect(KeyUtils.deviceKeyCode(ev("ShiftLeft", { shiftKey: true }), true)).toBe("ShiftLeft");
    expect(KeyUtils.deviceKeyCode(ev("ControlLeft", { ctrlKey: true }), false)).toBe("ControlLeft");
    expect(KeyUtils.deviceKeyCode(ev("AltLeft", { altKey: true }), false)).toBe("AltLeft");
  });
});

describe("KeyUtils.createChordTracker", () => {
  it("swallows the keyup that follows a chord sent as a single press", () => {
    const t = KeyUtils.createChordTracker();
    t.keyDown("ArrowRight", true);
    expect(t.keyUp("ArrowRight")).toBe(true);
  });

  it("swallows it only once", () => {
    const t = KeyUtils.createChordTracker();
    t.keyDown("ArrowRight", true);
    t.keyUp("ArrowRight");
    expect(t.keyUp("ArrowRight")).toBe(false);
  });

  it("lets the keyup of a plain press through", () => {
    const t = KeyUtils.createChordTracker();
    t.keyDown("ArrowRight", false);
    expect(t.keyUp("ArrowRight")).toBe(false);
  });

  it("tracks keys independently", () => {
    const t = KeyUtils.createChordTracker();
    t.keyDown("ArrowRight", true);
    expect(t.keyUp("ArrowLeft")).toBe(false);
    expect(t.keyUp("ArrowRight")).toBe(true);
  });

  it("forgets a chord whose keyup never came once the key is pressed again plainly", () => {
    // macOS sends no keyup while Cmd stays held, so the entry would otherwise eat the
    // keyup of a later plain press of the same key
    const t = KeyUtils.createChordTracker();
    t.keyDown("ArrowRight", true);
    t.keyDown("ArrowRight", false);
    expect(t.keyUp("ArrowRight")).toBe(false);
  });

  it("clear() drops everything", () => {
    const t = KeyUtils.createChordTracker();
    t.keyDown("ArrowRight", true);
    t.clear();
    expect(t.keyUp("ArrowRight")).toBe(false);
  });
});
