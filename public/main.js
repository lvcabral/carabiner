/*---------------------------------------------------------------------------------------------
 *  Carabiner - Simple Screen Capture and Remote Control App for Streaming Devices
 *
 *  Repository: https://github.com/lvcabral/carabiner
 *
 *  Copyright (c) 2024-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
const path = require("path");
const os = require("os");
const net = require("net");
const log = require("electron-log");
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Notification,
  systemPreferences,
  globalShortcut,
  powerMonitor,
  safeStorage,
  screen,
  shell,
} = require("electron");
const fs = require("fs");
const AutoLaunch = require("auto-launch");
const { saveSettings, loadSettings, makePair, newPairId, newId, redactSettings } = require("./settings");
const { connectADB, disconnectADB, isADBConnected, sendADBKey, sendADBText } = require("./adb");
const { connectATV, disconnectATV, isATVConnected, sendATVKey, sendATVText } = require("./appletv");
const {
  connectRDK,
  disconnectRDK,
  isRDKConnected,
  sendRDKKey,
  sendRDKText,
  launchRDKApp,
  testRDKConnection,
} = require("./rdk");
const { discoverRokuDevices } = require("./ssdp");
const {
  createMacOSMenu,
  updateAlwaysOnTopMenuItem,
  updateEnableAudioMenuItem,
  updateScreenshotMenuItems,
  updateRecordingMenuItems,
  updateScriptRecordingMenuItems,
  updateScriptsSubmenu,
  createTrayMenu,
  setWindowActions,
  updateTrayRecordingMenuItems,
  toggleDockIcon,
  createContextMenu,
  getTray,
  toggleFullScreen,
  isTogglingFullscreen,
  openDevTools,
  resetFullscreenVars,
  hideWindowSafely,
} = require("./menu");
const { checkForUpdates } = require("./updater");
const streamSignaling = require("./stream-signaling");
const {
  SIM_DEFAULT_PORT,
  isStreamDeviceId,
  streamDeviceId,
  streamLabel,
  hasLockedControl,
  urlHost,
  simulatorKey,
  dropDuplicateSimulators,
  publicSource,
} = require("./stream-utils");
const {
  tokenTail,
  publicAccount,
  defaultAccountLabel,
  findAccountByToken,
  normalizeRceAccounts,
  applyAccountDevices,
  applyAccountListings,
  mergeWindowSources,
  renameAccount,
  removeAccount,
  RCE_MISSING,
} = require("./rce-accounts");
const { startMcpServer, stopMcpServer, isRunning: isMcpRunning, getPort: getMcpPort } = require("./mcp-server");
const packageInfo = JSON.parse(fs.readFileSync(path.join(__dirname, "../package.json"), "utf8"));

if (require("electron-squirrel-startup") === true) app.quit();

// Single-instance lock — only one Carabiner process may run. Running a second
// instance would overwrite the shared settings.json, fail to bind the MCP port,
// and waste memory with extra Electron processes. When a second launch is
// attempted, bring the running instance forward instead (see issue #74).
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  app.quit();
} else {
  const surfaceWindow = (win) => {
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  };
  app.on("second-instance", () => {
    // Show the active Display window; if no window is enabled, show the Settings window.
    if (!surfaceWindow(getActiveWindow())) {
      surfaceWindow(mainWindow);
    }
  });
}

const isMacOS = process.platform === "darwin";
const isWindows = process.platform === "win32";
const isDev = process.env.ELECTRON_IS_DEV === "1";
const settings = loadSettings();
// Multi-window registry: each capture+control pair owns its own Display window.
let mainWindow = null; // settings (React) window; hoisted so helpers can reach it
const pairWindows = new Map(); // pairId -> BrowserWindow
const pairState = new Map(); // pairId -> { controlIp, controlType }
// Pairs whose window is being closed only to be re-created (e.g. frameless <-> regular window)
// and must therefore not be marked hidden by the close handler.
const recreatingPairs = new Set();
const senderToPair = new Map(); // webContents.id -> pairId (route renderer → main messages)
let activePairId = settings.activePairId || settings.pairs?.[0]?.id || "";
let isQuitting = false;
let captureDevices;

// WebRTC stream sources are exposed as pseudo capture devices (id "stream:<sourceId>") so a
// pair binds to one exactly like a capture card and every captureDeviceId-keyed path (windows,
// menus, MCP) keeps working. Hardware cards come from the renderers' enumeration.
function getStreamSources() {
  return settings?.streams?.sources || [];
}
function findStreamSource(deviceId) {
  return getStreamSources().find((s) => streamDeviceId(s) === deviceId);
}
// Access tokens (Cloud Emulator PATs) are stored encrypted with the OS keychain via
// safeStorage ("enc:<base64>") and never sent to a renderer; the UI only sees `hasToken`.
// Returns the encrypted form, or null when secure storage can't be used (e.g. Linux without a
// keyring, or access denied). Callers must get the user's consent before storing a token as
// plain text instead — see the set-stream-sources handler.
function trySealToken(token) {
  try {
    const weakBackend =
      typeof safeStorage.getSelectedStorageBackend === "function" &&
      safeStorage.getSelectedStorageBackend() === "basic_text";
    if (safeStorage.isEncryptionAvailable() && !weakBackend) {
      return "enc:" + safeStorage.encryptString(token).toString("base64");
    }
  } catch (error) {
    log.warn("[streams] token encryption unavailable:", error.message);
  }
  return null;
}
// Decrypting hits the OS keychain, so remember results (keyed by the sealed value) instead of
// decrypting on every control key press.
const unsealedTokens = new Map();
function unsealToken(token) {
  if (!token) return "";
  if (!token.startsWith("enc:")) return token;
  if (unsealedTokens.has(token)) return unsealedTokens.get(token);
  try {
    const plain = safeStorage.decryptString(Buffer.from(token.slice(4), "base64"));
    unsealedTokens.set(token, plain);
    return plain;
  } catch {
    return "";
  }
}
const getRceAccounts = () => settings?.rce?.accounts || [];
const publicAccounts = () => getRceAccounts().map(publicAccount);

// Encrypt a token for storage. Without secure storage, storing it as plain text needs the user's
// explicit consent (asked once, then remembered). Returns the value to store, or null if declined.
function sealTokenWithConsent(token) {
  const enc = trySealToken(token);
  if (enc) return enc;
  if (!settings.streams?.allowPlainTextTokens) {
    const choice = dialog.showMessageBoxSync(mainWindow || undefined, {
      type: "warning",
      title: "Secure storage unavailable",
      message: "The access token can't be stored securely.",
      detail:
        "Secure storage (the system keychain / keyring) is not available on this computer, so the " +
        "Cloud Emulator access token cannot be encrypted. Do you want to store it unencrypted in " +
        "Carabiner's settings file? Anyone who can read your user files would be able to use it. " +
        "You can revoke the token at any time in the Roku Cloud Emulator portal.",
      buttons: ["Don't Save", "Save Unencrypted"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (choice !== 1) return null;
    settings.streams = { ...(settings.streams || {}), allowPlainTextTokens: true };
  }
  return token;
}
// Source with its token decrypted, for main-process use only.
const withSecret = (source) => (source ? { ...source, token: unsealToken(source.token) } : source);

// Every stream source brings its own control device (ECP), sent from main: keys for a Cloud
// Emulator go through its authenticated Device API, a Simulator's to its ECP port, and a WebRTC
// stream URL's to port 8060 on the URL's host ("Same host as stream"; a hostname works too). The
// device lives in the control catalog flagged `managedBy: <sourceId>`, but is created/updated/
// removed together with its stream source instead of by hand, and never listed as a device.
const STREAM_CONTROL_PREFIX = "streamctl:";
const streamControlId = (src) => `${STREAM_CONTROL_PREFIX}${src.id}|ecp`;
function managedControlFor(src) {
  if (src.type === "webrtc") {
    const host = urlHost(src.url);
    return { id: streamControlId(src), ipAddress: `${host}:8060`, alias: `Same host: ${host}`, type: "Roku", linked: "", managedBy: src.id };
  }
  return {
    id: streamControlId(src),
    ipAddress: src.type === "rce" ? `Cloud Emulator #${src.deviceId}` : `${src.host}:${src.ecpPort || 8060}`,
    alias: src.name,
    type: src.type === "rce" ? "Roku Cloud Emulator" : "Roku",
    linked: "",
    managedBy: src.id,
  };
}
// Reconcile the managed control devices with the stream-source catalog. Returns whether anything
// changed. Pairs bound to a removed control are unbound; Simulator and Cloud Emulator pairs are
// always linked to their source's control (a WebRTC stream URL's pair may link any device).
// `notify: false` only fixes the pairs' links (reconcilePairs connects and tells the windows itself).
function syncManagedControls({ notify = true } = {}) {
  if (!settings.control) settings.control = { deviceList: [] };
  const sources = getStreamSources();
  const wanted = new Map(sources.map((src) => [streamControlId(src), src]));
  const before = JSON.stringify(settings.control.deviceList || []);
  const removedIds = (settings.control.deviceList || [])
    .filter((d) => d.managedBy && !wanted.has(d.id))
    .map((d) => d.id);
  const kept = (settings.control.deviceList || []).filter((d) => !d.managedBy || wanted.has(d.id));
  const list = kept.filter((d) => !d.managedBy);
  const managed = [];
  for (const [id, src] of wanted) {
    src.controlId = id;
    managed.push(managedControlFor(src));
  }
  settings.control.deviceList = [...list, ...managed];
  const relink = (p, controlDeviceId) => {
    p.controlDeviceId = controlDeviceId;
    if (!notify) return;
    if (controlDeviceId) connectPairControl(p.id);
    getWindow(p.id)?.webContents?.send("shared-window-channel", { type: "set-control-selected", payload: controlDeviceId });
  };
  for (const p of settings.pairs || []) {
    if (removedIds.includes(p.controlDeviceId)) relink(p, "");
    // A Simulator / Cloud Emulator control is built in and can't be changed, so keep its pair
    // locked to it.
    const src = sources.find((x) => streamDeviceId(x) === p.captureDeviceId && hasLockedControl(x.type));
    if (src && p.controlDeviceId !== streamControlId(src)) relink(p, streamControlId(src));
  }
  return before !== JSON.stringify(settings.control.deviceList) || removedIds.length > 0;
}
// Link a Simulator / Cloud Emulator pair to its source's built-in control, if it isn't already.
// Returns whether the pair changed. Used when a window opens, as pairs created on the fly (menu,
// tray, MCP switching to a source) start with no control.
function linkLockedControl(pair) {
  const src = getStreamSources().find((x) => streamDeviceId(x) === pair?.captureDeviceId && hasLockedControl(x.type));
  if (!src || pair.controlDeviceId === streamControlId(src)) return false;
  pair.controlDeviceId = streamControlId(src);
  return true;
}
// Tell the settings window and every Display window about the (possibly changed) control catalog.
function broadcastControlList() {
  mainWindow?.webContents?.send("update-control-device", { deviceList: settings.control.deviceList });
  mainWindow?.webContents?.send("stream-sources-updated", getStreamSources().map(publicSource));
  mainWindow?.webContents?.send("rce-accounts-updated", publicAccounts());
  for (const win of pairWindows.values()) {
    win?.webContents?.send("shared-window-channel", {
      type: "set-control-list",
      payload: settings.control.deviceList,
    });
  }
  mainWindow?.webContents?.send("pairs-updated", settings.pairs);
}

// Replace the stream-source catalog: close and drop the pairs of removed sources, re-sync the
// sources' built-in controls, save, then tell every window.
function commitStreamSources(sources) {
  sources = dropDuplicateSimulators(sources);
  const before = getStreamSources();
  settings.streams = { ...(settings.streams || {}), sources };
  const remaining = new Set(sources.map(streamDeviceId));
  const removed = (settings.pairs || []).filter(
    (p) => isStreamDeviceId(p.captureDeviceId) && !remaining.has(p.captureDeviceId)
  );
  removed.forEach((p) => closePair(p.id));
  settings.pairs = (settings.pairs || []).filter((p) => !removed.includes(p));
  if (removed.length && !getPair(activePairId)) {
    activePairId = settings.pairs[0]?.id || "";
    settings.activePairId = activePairId;
  }
  syncManagedControls();
  saveSettings(settings);
  broadcastControlList();
  rebuildMenus();
  // A Cloud Emulator device just chosen (or an account added) gets its state kept current.
  if (!rceStatusTimer) scheduleRceStatusRefresh();
  reconnectStartedDevices(before, sources);
}

// Only Cloud Emulator statuses changed: save and update the settings window and menus, without
// the control/pair re-sync and broadcasts of a catalog change.
function commitRceStatuses(sources) {
  const before = getStreamSources();
  settings.streams = { ...(settings.streams || {}), sources };
  saveSettings(settings);
  mainWindow?.webContents?.send("stream-sources-updated", sources.map(publicSource));
  rebuildMenus();
  reconnectStartedDevices(before, sources);
}

// Apply a catalog from a Cloud Emulator listing or lookup: nothing, the light status-only path,
// or a full commit.
const withoutStatus = (sources) => JSON.stringify(sources.map(({ status, ...rest }) => rest));
function updateRceSources(sources) {
  const before = getStreamSources();
  if (JSON.stringify(sources) === JSON.stringify(before)) return;
  if (withoutStatus(sources) === withoutStatus(before)) commitRceStatuses(sources);
  else commitStreamSources(sources);
}

// A Cloud Emulator device that came up (e.g. it took longer to boot than its window waited)
// reconnects its window.
function reconnectStartedDevices(before, after) {
  const wasRunning = new Set(before.filter((s) => s.status === "running").map((s) => s.id));
  after
    .filter((s) => s.type === "rce" && s.status === "running" && !wasRunning.has(s.id))
    .forEach((s) => restartStreamWindow(streamDeviceId(s)));
}

// Ask the window showing a stream source to connect again (a no-op unless its stream stopped).
function restartStreamWindow(captureDeviceId) {
  const pair = (settings.pairs || []).find((p) => p.captureDeviceId === captureDeviceId);
  getWindow(pair?.id)?.webContents?.send("shared-window-channel", { type: "restart-stream" });
}

// Video sources chosen on the Video tab (unchecked ones are hidden from menus and MCP too).
function getAllSources() {
  const hidden = new Set(settings?.video?.hiddenCaptureIds || []);
  const streams = getStreamSources()
    .filter((s) => s.chosen !== false)
    .map((s) => ({
      deviceId: streamDeviceId(s),
      label: s.name,
      kind: "stream",
      streamType: s.type,
      // A Cloud Emulator device's state ("running", "pending", "shutdown"...), shown in the menus.
      ...(s.status ? { status: s.status } : {}),
    }));
  return [...(captureDevices || []).filter((d) => !hidden.has(d.deviceId)), ...streams];
}

// ----- Cloud Emulator device state -----------------------------------------------------------
// Statuses are refreshed in the background while a Cloud Emulator device is chosen (so the menus
// show its state), quickly while one is starting. Picking a shut-down device from a menu or the
// Video tab offers to start it (the start dialog in the settings window).
const RCE_STATUS_REFRESH_MS = 60 * 1000;
const RCE_STARTING_REFRESH_MS = 5 * 1000;
let rceStatusTimer = null;

// List some accounts (ids) or all of them and merge the result into the catalog. Accounts that
// fail are reported, not fatal. Only saves/broadcasts when something changed.
// The accounts are listed in parallel (a slow or unreachable one doesn't hold up the others),
// then merged into the catalog as it is once they're back (see applyAccountListings: an account
// removed meanwhile is skipped, so its devices aren't brought back).
async function refreshRceAccounts(accountIds) {
  const targets = getRceAccounts().filter((a) => !accountIds || accountIds.includes(a.id));
  const listings = await Promise.allSettled(
    targets.map((a) => streamSignaling.listRceDevices({ token: unsealToken(a.token), apiUrl: a.apiUrl || "" }))
  );
  const { sources, errors } = applyAccountListings(getStreamSources(), getRceAccounts(), targets, listings, () =>
    newId("rce")
  );
  updateRceSources(sources);
  return { ok: Object.keys(errors).length === 0, errors };
}

const isChosenRce = (s) => s.type === "rce" && s.chosen !== false && s.status !== RCE_MISSING;

function scheduleRceStatusRefresh(delay) {
  stopRceStatusRefresh();
  if (isQuitting) return;
  const chosen = getStreamSources().filter(isChosenRce);
  if (!chosen.length) return; // nothing in the menus to keep current
  const starting = chosen.some((s) => s.status === "pending");
  rceStatusTimer = setTimeout(async () => {
    rceStatusTimer = null;
    // Only list the accounts with a device in the menus; while one is starting, only its account.
    const watched = getStreamSources().filter(isChosenRce);
    const pending = watched.filter((s) => s.status === "pending");
    const accountIds = [...new Set((pending.length ? pending : watched).map((s) => s.accountId).filter(Boolean))];
    if (accountIds.length) await refreshRceAccounts(accountIds).catch(() => {});
    scheduleRceStatusRefresh();
  }, delay ?? (starting ? RCE_STARTING_REFRESH_MS : RCE_STATUS_REFRESH_MS));
}

function stopRceStatusRefresh() {
  clearTimeout(rceStatusTimer);
  rceStatusTimer = null;
}

// Record a Cloud Emulator source's status (from a direct lookup) if it changed.
function setRceStatus(sourceId, status) {
  if (!status) return;
  updateRceSources(getStreamSources().map((s) => (s.id === sourceId ? { ...s, status } : s)));
}

// The current status of a Cloud Emulator video source ("stream:<id>"), looked up now (the cached
// one may be minutes old). Null for any other source, or when the API can't be reached.
async function freshRceStatus(captureDeviceId) {
  const src = findStreamSource(captureDeviceId);
  if (src?.type !== "rce" || src.status === RCE_MISSING) return null;
  try {
    const { status } = await streamSignaling.rceDeviceStatus(withSecret(src));
    setRceStatus(src.id, status);
    return status;
  } catch {
    return null;
  }
}

// Offer to start a shut-down Cloud Emulator device: the settings window shows the start dialog,
// which activates the source once the device is starting.
function promptRceStart(captureDeviceId) {
  const src = findStreamSource(captureDeviceId);
  if (!src || !mainWindow) return;
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send("rce-start-prompt", { deviceId: captureDeviceId, name: src.name });
}

// Menu actions that activate a source go through here: a shut-down Cloud Emulator device is
// offered to start instead (the menu is rebuilt so its radio/checkbox doesn't stay toggled).
async function activateFromMenu(captureDeviceId, activate) {
  if ((await freshRceStatus(captureDeviceId)) === "shutdown") {
    rebuildMenus();
    promptRceStart(captureDeviceId);
    return;
  }
  activate();
}
const recordingPairs = new Set(); // pairIds whose Display window is currently recording video
let isScriptRecording = false;
let isScriptPlaying = false;
let saveFlag = false;
let updateCheckTimeout = null;
let updateCheckInterval = null;

// Schedule the automatic update checks (initial delayed check + recurring one).
// No-op in dev or when the "Check for Updates" option is disabled. Safe to call
// repeatedly — it tears down any existing timers first.
function startUpdateChecks() {
  stopUpdateChecks();
  if (!app.isPackaged || settings.display.autoUpdate === false) {
    return;
  }
  // Check for updates 30 seconds after app start
  updateCheckTimeout = setTimeout(async () => {
    try {
      await checkForUpdates(settings);
    } catch (error) {
      console.error("Error checking for updates:", error);
    }
  }, 30000);

  // Check for updates every 24 hours
  updateCheckInterval = setInterval(
    async () => {
      try {
        await checkForUpdates(settings);
      } catch (error) {
        console.error("Error checking for updates:", error);
      }
    },
    24 * 60 * 60 * 1000
  );
}

// Cancel any scheduled automatic update checks.
function stopUpdateChecks() {
  if (updateCheckTimeout) {
    clearTimeout(updateCheckTimeout);
    updateCheckTimeout = null;
  }
  if (updateCheckInterval) {
    clearInterval(updateCheckInterval);
    updateCheckInterval = null;
  }
}

// Whether the active window is recording (menus' Start/Stop Recording act on it).
function isActiveRecording() {
  return recordingPairs.has(activePairId);
}

// ----- Pair / window helpers (module scope so both startup and IPC can use them) -----
// Single-window mode (default): only one Display window exists at a time; the menus offer a
// device-switch list instead of per-window Enabled/Visible toggles. Multi-window mode lets
// each enabled capture device have its own window.
function isSingleWindowMode() {
  return settings.display?.singleWindowMode !== false; // default true
}
function getPair(pairId) {
  return (settings.pairs || []).find((p) => p.id === pairId) || null;
}
function getActivePair() {
  return getPair(activePairId) || (settings.pairs || [])[0] || null;
}
function getWindow(pairId) {
  const win = pairWindows.get(pairId);
  return win && !win.isDestroyed() ? win : null;
}
function getActiveWindow() {
  const win = getWindow(activePairId);
  if (win) return win;
  for (const w of pairWindows.values()) {
    if (w && !w.isDestroyed()) return w;
  }
  return null;
}
function getDisplayWindows() {
  return [...pairWindows.values()].filter((w) => w && !w.isDestroyed());
}
function pairForEvent(event) {
  const id = event?.sender?.id;
  return id != null ? senderToPair.get(id) : undefined;
}
// Resolve an MCP deviceId to the pair bound to it; fall back to the active pair.
function pairIdForDeviceId(deviceId) {
  if (!deviceId) return activePairId;
  const p = (settings.pairs || []).find((x) => x.controlDeviceId === deviceId);
  return p ? p.id : activePairId;
}
// Resolve the target pair for an MCP action that drives a window (key/text/screenshot/record).
// In single-window mode only the one open window exists, so targeting a different configured
// device would silently act on the wrong window — reject with guidance to switch first.
function mcpActionPairId(deviceId) {
  const pairId = pairIdForDeviceId(deviceId);
  if (isSingleWindowMode() && deviceId && pairId !== activePairId) {
    throw new Error(
      "Single-window mode shows one window at a time. Call select_device (or show_display) to switch to this device before driving it."
    );
  }
  return pairId;
}
function setActivePair(pairId) {
  if (!pairId || activePairId === pairId) return;
  activePairId = pairId;
  settings.activePairId = pairId;
  saveSettings(settings);
  mainWindow?.webContents?.send("active-pair-changed", pairId);
  rebuildMenus();
}

// Title for a Display window: capture card name + linked control (so the macOS Window
// menu can tell multiple Display windows apart).
function pairWindowTitle(pair) {
  const cap = getAllSources().find((d) => d.deviceId === pair.captureDeviceId);
  const capName = cap?.label || "Display Window";
  // A stream's control is built in (same name), so just label the stream with its kind.
  if (cap?.kind === "stream") return streamLabel(cap);
  const ctl = pair.controlDeviceId
    ? settings.control?.deviceList?.find((d) => d.id === pair.controlDeviceId)
    : null;
  const ctlName = ctl ? ctl.alias || ctl.type : null;
  return ctlName ? `${capName} → ${ctlName}` : capName;
}

// Keep each open Display window's title in sync with its pair (capture + control).
function updateWindowTitles() {
  for (const [pairId, win] of pairWindows) {
    if (!win || win.isDestroyed()) continue;
    const pair = getPair(pairId);
    if (pair) win.setTitle(pairWindowTitle(pair));
  }
}

// Rebuild the macOS app menu and tray so their actions (and the "Active Window" indicator)
// target the current active window. Non-context menus capture a window reference at build
// time, so they must be rebuilt when the active window, device list, or control changes.
function rebuildMenus() {
  updateWindowTitles();
  if (!mainWindow) return;
  const active = getActiveWindow();
  const sources = getAllSources();
  if (isMacOS) {
    createMacOSMenu(mainWindow, active, packageInfo, settings, sources);
  }
  const tray = getTray();
  if (tray) {
    createTrayMenu(
      mainWindow,
      active,
      packageInfo,
      sources,
      settings,
      isActiveRecording(),
      switchControlDevice
    );
  }
  // Re-apply dynamic states that a fresh build resets. Screenshot/recording require the
  // active window to be visible; the rest just require an enabled window to exist.
  const hasWindow = !!active;
  const activeVisible = hasWindow && active.isVisible();
  const activeRecording = isActiveRecording();
  updateScreenshotMenuItems(activeVisible);
  updateRecordingMenuItems(activeVisible, activeRecording);
  updateTrayRecordingMenuItems(activeRecording, activeVisible);
  updateAlwaysOnTopMenuItem(getActivePair()?.alwaysOnTop !== false);
  updateEnableAudioMenuItem(getActivePair()?.audioEnabled === true);
  // No window → also disable "Start Script Recording" / "Run Script".
  updateScriptRecordingMenuItems(
    !hasWindow || isScriptRecording || isScriptPlaying,
    isScriptRecording,
    isScriptPlaying
  );
}

const appLauncher = new AutoLaunch({
  name: "Carabiner",
  path: app.getPath("exe"),
});

function createWindow(name, options, showOnStart = true) {
  const windowState = settings[name] || {
    width: options.width || 800,
    height: options.height || 600,
    x: undefined,
    y: undefined,
  };
  if (windowState.width < options.minWidth) {
    windowState.width = options.minWidth;
  }
  if (windowState.height < options.minHeight) {
    windowState.height = options.minHeight;
  }
  const win = new BrowserWindow({
    ...options,
    ...windowState,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: true,
    },
    show: showOnStart,
  });

  win.on("close", (event) => {
    if (!win.isFullScreen()) {
      const bounds = win.getBounds();
      settings[name] = bounds;
      saveSettings(settings);
    }
    if (name === "mainWindow" && !isQuitting) {
      event.preventDefault();
      win?.hide();
      quitIfNoWindowsLeft();
    }
  });

  return win;
}

function createMainWindow() {
  const win = createWindow(
    "mainWindow",
    {
      height: isMacOS ? 650 : 675,
      width: 820,
      minHeight: isMacOS ? 650 : 675,
      minWidth: 820,
      maximizable: false,
      resizable: false,
      autoHideMenuBar: true,
      icon: __dirname + "/images/icon.ico",
    },
    settings.display.showSettingsOnStart
  );

  win.loadURL(`file://${path.join(__dirname, "../build/index.html")}`);
  win.removeMenu();
  win.setMenuBarVisibility(false);
  keepSettingsAboveDisplays(win);
  return win;
}

// Display windows float ("floating" level 1) when Always on Top is on, so a large one can
// cover the settings window entirely. While settings has focus, float it one level above
// them; drop back to the normal level once a Display window or another app takes focus.
// Plain blur isn't used to lower it on macOS: a sheet (e.g. a message box) attached to
// settings blurs it, and lowering then would hide the sheet behind the Display window.
function keepSettingsAboveDisplays(win) {
  const lower = () => {
    if (!win.isDestroyed() && win.isAlwaysOnTop()) win.setAlwaysOnTop(false);
  };
  win.on("focus", () => win.setAlwaysOnTop(true, "floating", 2));
  win.on("hide", lower);
  app.on("browser-window-focus", (event, focused) => {
    if (focused !== win) lower();
  });
  if (isMacOS) {
    app.on("did-resign-active", lower);
  } else {
    // Focus moved outside the app (no focused window once the blur settles).
    win.on("blur", () => setImmediate(() => !BrowserWindow.getFocusedWindow() && lower()));
  }
}

// `npm run dev` live reload: scripts/dev.js messages us over its IPC channel once a src/
// rebuild has finished ("reload-settings") or display.html/render.js changed ("reload-display").
// Main-process files are handled by dev.js restarting Electron.
function startDevReload() {
  if (!isDev || !process.send) return;
  process.on("message", (msg) => {
    const displayWindows = new Set(pairWindows.values());
    let targets;
    if (msg === "reload-settings") {
      targets = BrowserWindow.getAllWindows().filter((w) => !displayWindows.has(w));
    } else if (msg === "reload-display") {
      targets = [...displayWindows];
    } else {
      return;
    }
    console.log(`[dev] ${msg}: reloading ${targets.length} window(s)`);
    targets.forEach((w) => w.isDestroyed() || w.webContents.reloadIgnoringCache());
  });
}

// Resolve the RDK connection config ({host,port,token}) for a "<host:port>|rdk" device id.
function findRDKDeviceConfig(deviceId) {
  if (typeof deviceId !== "string" || !deviceId.endsWith("|rdk")) return null;
  const device = (settings.control.deviceList || []).find((d) => d.id === deviceId);
  if (!device) {
    const [hostPort] = deviceId.split("|");
    const [host, portStr] = hostPort.split(":");
    const port = parseInt(portStr, 10);
    if (!host || Number.isNaN(port)) return null;
    return { host, port, token: "" };
  }
  return { host: device.ipAddress, port: device.port, token: device.token || "" };
}

// True when another pair is still bound to the same control device id.
function isControlTargetSharedByOthers(pairId, deviceId) {
  if (!deviceId) return false;
  return (settings.pairs || []).some((p) => p.id !== pairId && p.controlDeviceId === deviceId);
}

// Connect (or re-register) the control device a pair is bound to, recording its
// routing target in pairState. Connecting the same target twice is a no-op in the
// control modules, so two pairs sharing a device safely share one connection.
function connectPairControl(pairId) {
  const pair = getPair(pairId);
  if (!pair) return;
  const deviceId = pair.controlDeviceId || "";
  const [ip = "", type = ""] = deviceId ? deviceId.split("|") : [];
  pairState.set(pairId, { controlDeviceId: deviceId, controlIp: ip, controlType: type });
  if (!deviceId) return;
  if (type === "adb") connectADB(ip, settings.control?.adbPath);
  else if (type === "atv") connectATV(ip, settings.control?.atvremotePath);
  else if (type === "rdk") {
    const cfg = findRDKDeviceConfig(deviceId);
    if (cfg) connectRDK(cfg.host, cfg.port, cfg.token);
  }
}

// Disconnect the control device for a pair, unless another pair still uses it.
function disconnectPairControl(pairId, deviceId) {
  const id = deviceId ?? pairState.get(pairId)?.controlDeviceId;
  if (!id || isControlTargetSharedByOthers(pairId, id)) return;
  const [ip = "", type = ""] = id.split("|");
  if (type === "adb") disconnectADB(ip);
  else if (type === "atv") disconnectATV(ip);
  else if (type === "rdk") {
    const cfg = findRDKDeviceConfig(id);
    if (cfg) disconnectRDK(cfg.host, cfg.port);
  }
}

// Windows/Linux without the tray icon (taskbar mode): once the settings window is closed and no
// Display window exists, nothing on screen or in the taskbar can bring the app back, so quit
// instead of lingering invisibly. Tray mode keeps running (the tray restores the windows), and so
// does an app whose Display windows are merely hidden (the global shortcut shows them again).
// Deferred a moment so flows that close one window and open another (switching windows,
// re-creating a window) don't trigger it.
function quitIfNoWindowsLeft() {
  if (isMacOS) return;
  setTimeout(() => {
    if (isQuitting || settings.display?.showInDock === false || recreatingPairs.size > 0) return;
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) return;
    if (pairWindows.size > 0) return;
    app.quit();
  }, 300);
}

// True once both the settings window and every Display window are hidden — used on
// macOS dock mode to hide the whole app.
function allWindowsHidden() {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) return false;
  return getDisplayWindows().every((w) => !w.isVisible());
}

function createDisplayWindow(pair) {
  let sizeFromRes = null;
  if (typeof pair.resolution === "string" && pair.resolution.includes("px")) {
    sizeFromRes = pair.resolution.split("|").map((dim) => parseInt(dim.replace("px", ""), 10) + 15);
  }

  const regular = pair.regularWindow === true;
  const windowOptions = {
    width: sizeFromRes?.[0] ?? 820,
    height: sizeFromRes?.[1] ?? 461,
    minWidth: 500,
    minHeight: 290,
    alwaysOnTop: pair.alwaysOnTop !== false,
    skipTaskbar: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: true,
      backgroundThrottling: false,
    },
    ...(regular
      ? // Regular window: native title bar, border, shadow and resizing.
        { title: pairWindowTitle(pair), backgroundColor: "#000000" }
      : // Frameless transparent overlay (Windows 11: also remove the 1-pixel border, below).
        {
          titleBarStyle: "hidden",
          transparent: true,
          darkTheme: false,
          hasShadow: false,
          frame: false,
        }),
  };

  // Additional Windows-specific options to remove the border completely
  if (isWindows && !regular) {
    windowOptions.thickFrame = false;
    windowOptions.titleBarOverlay = false;
    // Windows 11 specific options
    windowOptions.roundedCorners = false;
    windowOptions.shadow = false;
  }

  // Per-pair saved bounds override the size derived from resolution.
  const windowState = pair.bounds || {
    width: windowOptions.width,
    height: windowOptions.height,
    x: undefined,
    y: undefined,
  };
  if (windowState.width < windowOptions.minWidth) {
    windowState.width = windowOptions.minWidth;
  }
  if (windowState.height < windowOptions.minHeight) {
    windowState.height = windowOptions.minHeight;
  }

  const win = new BrowserWindow({
    ...windowOptions,
    ...windowState,
    show: false, // Always start hidden for Windows 11 fix
  });

  if (isMacOS && !regular) win.setWindowButtonVisibility(false);
  // Pass the pair id to the renderer so it knows which capture/control it owns.
  win.loadFile("public/display.html", { query: { pairId: pair.id } });
  win.setResizable(true);
  // A regular window on Windows/Linux would show Electron's default menu bar (which also changes
  // the frame size); this app has no per-window menu, so remove it BEFORE measuring the frame.
  if (regular && !isMacOS) win.removeMenu();
  // Saved bounds may come from the other window style (frameless <-> regular differ by the title
  // bar / frame and the video inset), so fit the content area back to 16:9 for this style,
  // keeping the outer width.
  const [outerWidth] = win.getSize();
  const [contentWidth0] = win.getContentSize();
  const frameWidth = regular ? outerWidth - contentWidth0 : 0; // 0 on macOS
  const contentWidth = outerWidth - frameWidth;
  win.setContentSize(
    contentWidth,
    regular ? Math.round((contentWidth * 9) / 16) : Math.round(((contentWidth - 16) * 9) / 16) + 9
  );
  if (regular && isWindows) {
    // Windows' native aspect-ratio handling does not account for the title bar / frame reliably
    // (black bars left and right), so keep the CONTENT area 16:9 ourselves while the user drags.
    win.on("will-resize", (event, newBounds, details) => {
      const [outerW, outerH] = win.getSize();
      const [contentW, contentH] = win.getContentSize();
      const frameW = outerW - contentW;
      const frameH = outerH - contentH;
      const edge = details?.edge || "";
      let w = newBounds.width - frameW;
      let h = newBounds.height - frameH;
      // Dragging only the top/bottom edge is height-driven; anything else follows the width.
      if (/top|bottom/.test(edge) && !/left|right/.test(edge)) w = Math.round((h * 16) / 9);
      else h = Math.round((w * 9) / 16);
      const width = w + frameW;
      const height = h + frameH;
      // Keep the edge opposite to the one being dragged anchored.
      const x = edge.includes("left") ? newBounds.x + newBounds.width - width : newBounds.x;
      const y = edge.includes("top") ? newBounds.y + newBounds.height - height : newBounds.y;
      event.preventDefault();
      win.setBounds({ x, y, width, height });
    });
  } else if (regular && !isMacOS) {
    // Linux: the ratio applies to the whole window, so tell Electron the frame is extra size.
    const [winW, winH] = win.getSize();
    const [contentW, contentH] = win.getContentSize();
    win.setAspectRatio(16 / 9, { width: winW - contentW, height: winH - contentH });
  } else {
    // Frameless overlay, or macOS where the ratio already applies to the content area (adding the
    // extra size there over-compensates and leaves black bars above and below the video).
    win.setAspectRatio(16 / 9);
  }

  // Keep our pair-based title (capture + control) instead of the page's <title>, so the
  // macOS Window menu can distinguish multiple Display windows.
  win.on("page-title-updated", (e) => e.preventDefault());
  win.setTitle(pairWindowTitle(pair));

  win.isRegularWindow = regular;
  pairWindows.set(pair.id, win);
  senderToPair.set(win.webContents.id, pair.id);

  const saveBounds = () => {
    if (!win.isFullScreen()) {
      const target = getPair(pair.id);
      if (target) {
        target.bounds = win.getBounds();
        saveSettings(settings);
      }
    }
  };

  if (isWindows && !regular) {
    // Apply Windows 11 specific fixes after the window is ready
    win.once("ready-to-show", () => {
      win.setBackgroundColor("#00000000");
      if (pair.visible !== false) win.show();
    });
    // Workaround: frameless windows on Windows 11 flash a title bar on focus changes.
    win.on("blur", () => win.setBackgroundColor("#00000000"));
    win.on("show", () => win.setBackgroundColor("#00000000"));
    win.on("restore", () => win.setBackgroundColor("#00000000"));
  } else {
    win.once("ready-to-show", () => {
      if (pair.visible !== false) win.show();
    });
  }

  win.on("focus", () => {
    if (isWindows && !regular) win.setBackgroundColor("#00000000");
    setActivePair(pair.id);
  });

  if (!isMacOS && !regular) {
    win.on("system-context-menu", (event) => event.preventDefault());
  }

  win.on("move", () => {
    win.webContents.send("window-moved");
    saveBounds();
  });

  win.on("resize", () => {
    if (!win.isFullScreen() && !isTogglingFullscreen()) {
      saveBounds();
    }
    if (!isTogglingFullscreen()) {
      if (!isMacOS) resetFullscreenVars();
      const [width, height] = win.getSize();
      mainWindow?.webContents?.send("shared-window-channel", {
        type: "window-resized",
        payload: { width, height, pairId: pair.id },
      });
    }
  });

  win.on("enter-full-screen", () => win.webContents.send("enter-full-screen"));
  win.on("leave-full-screen", () => win.webContents.send("leave-full-screen"));

  win.on("show", () => {
    win.webContents.send("window-show");
    // Rebuild menus so window-specific actions reflect the new visibility/active window.
    rebuildMenus();
  });

  win.on("hide", () => {
    win.webContents.send("window-hide");
    if (isMacOS && settings.display?.showInDock && !isTogglingFullscreen() && allWindowsHidden()) {
      app.hide();
    }
    if (isScriptRecording) {
      isScriptRecording = false;
    }
    rebuildMenus();
  });

  win.on("minimize", () => {
    win.webContents.send("window-minimize");
    if (isScriptRecording) isScriptRecording = false;
    rebuildMenus();
  });

  win.on("restore", () => {
    win.webContents.send("window-restore");
    rebuildMenus();
  });

  // Closing one Display window no longer quits the app — it just hides that pair.
  // The app quits via the tray/menu Quit, before-quit, or window-all-closed policy.
  win.on("close", () => {
    saveBounds();
    const target = getPair(pair.id);
    // Only a user-initiated close marks the pair hidden; on app quit we preserve the
    // last visibility so windows reopen as they were on the next launch.
    if (target && !isQuitting && !recreatingPairs.has(pair.id)) {
      target.visible = false;
      saveSettings(settings);
    }
    senderToPair.delete(win.webContents.id);
    pairWindows.delete(pair.id);
    recordingPairs.delete(pair.id);
    streamSignaling.stopSession(pair.id);
    if (!isQuitting) disconnectPairControl(pair.id);
    pairState.delete(pair.id);
    resetFullscreenVars();
    if (!isQuitting) quitIfNoWindowsLeft();
  });

  return win;
}

// Open (create + connect + show) the Display window for a pair if not already open.
function openPair(pair) {
  if (!pair || getWindow(pair.id)) return getWindow(pair.id);
  // Before the window loads its pair config, so it starts with the stream's control linked.
  if (linkLockedControl(pair)) saveSettings(settings);
  const win = createDisplayWindow(pair);
  setAlwaysOnTop(pair.alwaysOnTop !== false, win);
  connectPairControl(pair.id);
  return win;
}

// Close and tear down the Display window for a pair.
function closePair(pairId) {
  const win = getWindow(pairId);
  if (win) win.close();
  streamSignaling.stopSession(pairId);
}

// Enable/disable a pair (pair.visible is the "enabled" flag = whether a Display window
// exists for the capture device). Enabling opens+shows the window; disabling closes it.
// Temporary show/hide of an enabled window is a separate concern (the global shortcut).
function togglePairVisibility(pairId, enabled) {
  const pair = getPair(pairId);
  if (!pair) return;
  pair.visible = enabled;
  saveSettings(settings);
  if (enabled) {
    let win = getWindow(pairId);
    if (!win) win = openPair(pair);
    win?.show();
  } else {
    closePair(pairId);
  }
  mainWindow?.webContents?.send("pairs-updated", settings.pairs);
}

// Switch the control device bound to a pair (defaults to the active pair). Reconciles
// the pair's control connection and notifies only that pair's Display window.
function switchControlDevice(deviceId, pairId = activePairId) {
  if (!deviceId) return;
  const pair = getPair(pairId);
  if (!pair) return;
  const prevDeviceId = pair.controlDeviceId;
  pair.controlDeviceId = deviceId;
  saveSettings(settings);
  if (prevDeviceId && prevDeviceId !== deviceId) {
    disconnectPairControl(pairId, prevDeviceId);
  }
  connectPairControl(pairId);
  const win = getWindow(pairId);
  win?.webContents?.send("shared-window-channel", {
    type: "set-control-selected",
    payload: deviceId,
  });
  win?.webContents?.send("shared-window-channel", {
    type: "set-control-list",
    payload: settings.control.deviceList,
  });
  mainWindow?.webContents?.send("update-control-device", {
    deviceId,
    deviceList: settings.control.deviceList,
    pairId,
  });
  mainWindow?.webContents?.send("pairs-updated", settings.pairs);
  rebuildMenus();
}

// Single-window mode: make this capture device the one and only Display window, closing
// every other window and marking their pairs hidden. Creates the pair on demand.
function switchToWindow(captureDeviceId) {
  if (!captureDeviceId) return;
  if (!settings.pairs) settings.pairs = [];
  let pair = settings.pairs.find((p) => p.captureDeviceId === captureDeviceId);
  if (!pair) {
    pair = makePair({ id: captureDeviceId, captureDeviceId, controlDeviceId: "", visible: true });
    settings.pairs.push(pair);
  }
  // Hide every other pair. They are kept (not forgotten) even without a linked control: a pair
  // also holds its window settings (Regular Window, border, size, audio...), which must survive
  // switching away and coming back.
  settings.pairs.forEach((p) => {
    if (p.id !== pair.id) p.visible = false;
  });
  pair.visible = true;
  activePairId = pair.id;
  settings.activePairId = pair.id;
  saveSettings(settings);
  // Close any window that isn't the one we're switching to.
  for (const id of [...pairWindows.keys()]) {
    if (id !== pair.id) closePair(id);
  }
  let win = getWindow(pair.id);
  if (!win) win = openPair(pair);
  win?.show();
  mainWindow?.webContents?.send("pairs-updated", settings.pairs);
  mainWindow?.webContents?.send("active-pair-changed", pair.id);
  rebuildMenus();
}

// In single-window mode keep at most one visible pair (the active one, else the first
// visible) and point activePairId at it. No-op in multi-window mode.
function enforceSingleWindowInvariant() {
  if (!isSingleWindowMode()) return;
  const visible = (settings.pairs || []).filter((p) => p.visible !== false);
  if (visible.length === 0) return;
  const keep = visible.find((p) => p.id === activePairId) || visible[0];
  settings.pairs.forEach((p) => {
    if (p.id !== keep.id) p.visible = false;
  });
  activePairId = keep.id;
  settings.activePairId = keep.id;
}

// Enable/disable a capture device's Display window from the tray / General grid, creating the
// pair on demand. In single-window mode, enabling a device switches the lone window to it.
function setCaptureWindowEnabled(captureDeviceId, enabled) {
  if (!captureDeviceId) return;
  if (!settings.pairs) settings.pairs = [];
  if (isSingleWindowMode()) {
    if (enabled) {
      switchToWindow(captureDeviceId);
      return;
    }
    // Disabling the single window: close it (allowing zero windows).
    const pair = settings.pairs.find((p) => p.captureDeviceId === captureDeviceId);
    if (pair) {
      pair.visible = false;
      saveSettings(settings);
      closePair(pair.id);
    }
    mainWindow?.webContents?.send("pairs-updated", settings.pairs);
    rebuildMenus();
    return;
  }
  let pair = settings.pairs.find((p) => p.captureDeviceId === captureDeviceId);
  if (enabled) {
    if (!pair) {
      pair = makePair({ id: captureDeviceId, captureDeviceId, controlDeviceId: "", visible: true });
      settings.pairs.push(pair);
    } else {
      pair.visible = true;
    }
    saveSettings(settings);
    let win = getWindow(pair.id);
    if (!win) win = openPair(pair);
    win?.show();
  } else if (pair) {
    // Keep the disabled pair: it remembers this window's settings for when it is enabled again.
    pair.visible = false;
    saveSettings(settings);
    closePair(pair.id);
  }
  mainWindow?.webContents?.send("pairs-updated", settings.pairs);
  rebuildMenus();
}

// Show/hide an already-enabled window (transient — does NOT change the enabled flag, so
// the window stays in the registry and reopens on next launch). Gives the menu a way to
// re-show a window that was hidden via the shortcut or the Close Window command.
function setCaptureWindowVisible(captureDeviceId, visible) {
  const pair = (settings.pairs || []).find((p) => p.captureDeviceId === captureDeviceId);
  if (!pair) return;
  const win = getWindow(pair.id);
  if (!win) return; // not enabled
  if (visible) win.show();
  else hideWindowSafely(win, settings);
  rebuildMenus();
}

// Whether an enabled window is currently shown (used for the "Visible" menu checkbox).
function isCaptureWindowVisible(captureDeviceId) {
  const pair = (settings.pairs || []).find((p) => p.captureDeviceId === captureDeviceId);
  if (!pair) return false;
  const win = getWindow(pair.id);
  return !!win && win.isVisible();
}

// Reconcile the live windows with settings.pairs: open enabled, close disabled/removed,
// and apply control-device changes. Existing enabled windows are left as-is so a
// shortcut-driven hide isn't undone by an unrelated settings edit.
function reconcilePairs(newPairs) {
  const next = (newPairs || []).map((p) => makePair(p));
  const nextIds = new Set(next.map((p) => p.id));

  // Close windows whose pair was removed entirely.
  for (const id of [...pairWindows.keys()]) {
    if (!nextIds.has(id)) closePair(id);
  }

  // Detect control-device changes before we overwrite settings.pairs.
  const prevById = new Map((settings.pairs || []).map((p) => [p.id, p]));
  settings.pairs = next;
  // A Simulator / Cloud Emulator pair created by any path (Video tab, tray, MCP) is linked to its
  // built-in control before its window opens (the loop below connects it and tells the window).
  syncManagedControls({ notify: false });
  if (!nextIds.has(activePairId)) {
    activePairId = next[0]?.id || "";
    settings.activePairId = activePairId;
  }
  // Single-window mode: collapse to one visible pair (the General grid enforces this in the
  // UI, but enforce here too so the loop below closes any extra windows and the active pair
  // follows the visible one).
  enforceSingleWindowInvariant();
  saveSettings(settings);

  for (const pair of next) {
    const prev = prevById.get(pair.id);
    const win = getWindow(pair.id);
    // Disabled pair: ensure its window is closed (so it can't be re-shown by the shortcut).
    if (pair.visible === false) {
      if (win) closePair(pair.id);
      continue;
    }
    // Enabled but no window yet: open it.
    if (!win) {
      openPair(pair);
      continue;
    }
    // The window style (frameless overlay <-> regular window) can't change on a live window, so
    // re-create it, keeping the pair enabled.
    if (prev && prev.regularWindow !== pair.regularWindow) {
      recreatingPairs.add(pair.id);
      try {
        closePair(pair.id);
      } finally {
        recreatingPairs.delete(pair.id);
      }
      openPair(pair);
      continue;
    }
    // Enabled with an existing window: apply only control-device changes.
    if (!prev || prev.controlDeviceId !== pair.controlDeviceId) {
      if (prev?.controlDeviceId) disconnectPairControl(pair.id, prev.controlDeviceId);
      connectPairControl(pair.id);
      win.webContents.send("shared-window-channel", {
        type: "set-control-selected",
        payload: pair.controlDeviceId,
      });
    }
  }
}

function setAlwaysOnTop(alwaysOnTop, window) {
  if (alwaysOnTop === false) {
    window.setAlwaysOnTop(false);
  } else {
    window.setAlwaysOnTop(true, "floating", 1);
  }
  updateAlwaysOnTopMenuItem(alwaysOnTop);
}

function registerShortcut(shortcut) {
  globalShortcut.unregisterAll();
  if (!shortcut) return;
  // An invalid accelerator (e.g. a modifier alone, saved by an older build) makes
  // register() throw; log it instead of crashing the app.
  let registered = false;
  try {
    registered = globalShortcut.register(shortcut, toggleDisplayWindows);
  } catch (err) {
    console.warn(`Invalid shortcut "${shortcut}": ${err.message}`);
    return;
  }
  if (!registered) console.warn(`Shortcut "${shortcut}" is already in use by another app`);
}

// Global shortcut toggles all Display windows together: if any is visible, hide them
// all; otherwise show them all. Deterministic regardless of which window has focus.
function toggleDisplayWindows() {
  const wins = getDisplayWindows();
  if (wins.length === 0) return;
  if (wins.some((w) => w.isVisible())) {
    wins.forEach((w) => {
      if (w.isVisible()) hideWindowSafely(w, settings);
    });
  } else {
    wins.forEach((w) => w.show());
  }
}

app.whenReady().then(async () => {
  // Second instance: the lock holder handles focusing; bail before creating windows.
  if (!gotInstanceLock) return;
  if (process.platform !== "linux") {
    try {
      const access = systemPreferences.getMediaAccessStatus("camera");
      if (access !== "granted") {
        const camAllowed = await systemPreferences
          .askForMediaAccess("camera")
          .then(async (access) => {
            if (!access) {
              new Notification({
                title: "Camera Access",
                body: "Camera access is required to use this app",
              }).show();
              return false;
            }
            return true;
          });

        if (!camAllowed) {
          app.quit();
        }
      }
    } catch (error) {
      console.log("Error requesting access to the camera:", error.message);
    }
  }

  mainWindow = createMainWindow();
  startDevReload();
  // Group Cloud Emulator sources saved by an earlier version into accounts (needs safeStorage,
  // so it runs once the app is ready rather than in loadSettings).
  if (normalizeRceAccounts(settings, { unseal: unsealToken, newId: () => newId("acct") })) {
    saveSettings(settings);
  }
  syncManagedControls(); // create the controls of stream sources saved by an earlier version
  // Single-window mode (default) keeps only one window; collapse any stray extra-visible
  // pairs before opening so we never open more than one on launch.
  enforceSingleWindowInvariant();
  // Open a Display window for each ENABLED pair (visible !== false). Disabled pairs are
  // remembered in settings but have no window until enabled.
  (settings.pairs || []).filter((p) => p.visible !== false).forEach((pair) => openPair(pair));
  // Drive the windows submenu: Enabled/Visible (multi mode) or device switch (single mode).
  setWindowActions({
    enableCapture: (deviceId, enabled) =>
      enabled
        ? activateFromMenu(deviceId, () => setCaptureWindowEnabled(deviceId, true))
        : setCaptureWindowEnabled(deviceId, false),
    setVisible: setCaptureWindowVisible,
    isVisible: isCaptureWindowVisible,
    switchDevice: (deviceId) => activateFromMenu(deviceId, () => switchToWindow(deviceId)),
  });
  scheduleRceStatusRefresh();

  // With no Display window (no capture device connected, or all disabled) there's nothing
  // to look at, so always show the settings window at start so the user can configure one.
  const anyEnabledPair = (settings.pairs || []).some((p) => p.visible !== false);
  if (!anyEnabledPair && mainWindow && !mainWindow.isVisible()) {
    mainWindow.show();
    mainWindow.focus();
  }

  // --- Allow Mac to sleep (issue #91) ---------------------------------------
  // Live audio I/O (and the playing <video>) cause macOS to hold
  // PreventUserIdleSystemSleep / "Video Wake Lock" assertions, which keep the
  // machine awake. The app can't suppress those assertions directly, so when
  // the user locks the screen we pause the capture stream (releasing them) and
  // resume it on unlock. Controlled by settings.display.allowSleep (default on).
  //
  // We deliberately only act on screen lock/unlock — a deterministic
  // "user walked away / came back" signal — rather than an idle timeout, so
  // passively watching the stream never pauses it. The trade-off is that the
  // Mac only sleeps once the screen is locked, not on plain inactivity.
  let sleepWatcherStarted = false;
  let autoSuspended = false;

  function suspendCapture() {
    const windows = getDisplayWindows();
    if (autoSuspended || windows.length === 0) return;
    autoSuspended = true;
    if (isDev) log.info("[allow-sleep] screen locked — pausing capture");
    windows.forEach((win) => win.webContents.send("auto-suspend"));
  }

  function resumeCapture() {
    if (!autoSuspended) return;
    autoSuspended = false;
    if (isDev) log.info("[allow-sleep] screen unlocked — resuming capture");
    getDisplayWindows().forEach((win) => {
      if (win.isVisible()) win.webContents.send("auto-resume");
    });
  }

  function startSleepWatcher() {
    if (sleepWatcherStarted) return;
    sleepWatcherStarted = true;
    if (isDev) log.info("[allow-sleep] watcher started — pausing capture on screen lock");
    powerMonitor.on("lock-screen", suspendCapture);
    powerMonitor.on("unlock-screen", resumeCapture);
  }

  function stopSleepWatcher() {
    sleepWatcherStarted = false;
    powerMonitor.removeListener("lock-screen", suspendCapture);
    powerMonitor.removeListener("unlock-screen", resumeCapture);
    if (autoSuspended) resumeCapture();
  }

  if (isMacOS) {
    // macOS only: this works around the macOS audio/video sleep assertions and the
    // toggle is hidden on other platforms (see DisplaySection.js).
    if (settings.display?.allowSleep !== false) {
      startSleepWatcher();
    } else if (isDev) {
      log.info("[allow-sleep] watcher not started — display.allowSleep is disabled");
    }
    createMacOSMenu(mainWindow, getActiveWindow(), packageInfo, settings, getAllSources());
    // Ensure menu reflects the active pair's always on top / audio state from settings
    updateAlwaysOnTopMenuItem(getActivePair()?.alwaysOnTop !== false);
    updateEnableAudioMenuItem(getActivePair()?.audioEnabled === true);
  }

  // This is a workaround for the issue where frameless windows on Windows 11
  // show a title bar when the window loses focus.
  function resetFramelessWindow() {
    if (isWindows) {
      setTimeout(() => {
        getDisplayWindows().forEach((win) => {
          if (!win.isRegularWindow) win.setBackgroundColor("#00000000");
        });
      }, 1000);
    }
  }

  // Initialize dock/tray mode based on user setting (both macOS and Windows)
  if (isMacOS || isWindows) {
    const showInDock = settings.display.showInDock !== false; // Default to true
    toggleDockIcon(showInDock, mainWindow, getActiveWindow(), packageInfo);
  }

  // Normalize all menu enable-states once windows + tray exist (disables window-specific
  // actions when there is no enabled/active window).
  rebuildMenus();

  if (settings.display?.shortcut) {
    registerShortcut(settings.display.shortcut);
  }

  // Initialize version checking (only in production and if enabled)
  startUpdateChecks();

  // Hide the whole app on macOS dock mode once every window is hidden. Per-window
  // show/hide/minimize/restore handlers live in createDisplayWindow().
  if (isMacOS) {
    mainWindow.on("hide", () => {
      if (settings.display?.showInDock && !isTogglingFullscreen() && allWindowsHidden()) {
        app.hide();
      }
    });
  }

  ipcMain.on("shared-window-channel", (event, arg) => {
    // Resolve which pair this message targets: explicit pairId (from the settings UI),
    // the sending Display window (renderer → main), else the active pair.
    const pairId = arg.pairId || pairForEvent(event) || activePairId;
    const targetWin = getWindow(pairId);
    const pair = getPair(pairId);

    // Forward renderer-bound appearance/control messages to the target pair's window.
    // Control-key sends originate from the renderer (no echo), and the messages below
    // are handled with bespoke forwarding/visibility logic.
    const NO_FORWARD = new Set([
      "set-video-stream",
      "set-capture-devices",
      "send-adb-key",
      "send-adb-text",
      "send-atv-key",
      "send-atv-text",
      "send-rdk-key",
      "send-rdk-text",
      "clear-overlay-image",
      "set-display-size",
    ]);
    if (!NO_FORWARD.has(arg.type)) {
      targetWin?.webContents?.send("shared-window-channel", arg);
    }
    saveFlag = true;
    if (arg.type && arg.type === "set-capture-devices") {
      const newDevices = JSON.parse(arg.payload);

      // De-dupe: every Display window reports the same hardware list on load, so only
      // rebuild the tray when the global list actually changes.
      const devicesChanged =
        !captureDevices ||
        captureDevices.length !== newDevices.length ||
        !captureDevices.every((oldDev) =>
          newDevices.some((newDev) => newDev.deviceId === oldDev.deviceId)
        ) ||
        !newDevices.every((newDev) =>
          captureDevices.some((oldDev) => oldDev.deviceId === newDev.deviceId)
        );

      // If the sending pair's capture device was removed and its window is hidden, show it.
      if (
        pair?.captureDeviceId &&
        !isStreamDeviceId(pair.captureDeviceId) &&
        !newDevices.find((device) => device.deviceId === pair.captureDeviceId) &&
        targetWin &&
        !targetWin.isVisible()
      ) {
        targetWin.show();
      }

      captureDevices = newDevices;
      mainWindow?.webContents?.send("shared-window-channel", arg);

      // Rebuild menus so device-name labels (incl. the active-window indicator) refresh.
      if (devicesChanged) rebuildMenus();
    } else if (arg.type && arg.type === "set-video-stream") {
      saveFlag = false;
      let deviceIdChanged = false;
      if (pair && arg.payload?.video?.deviceId?.exact) {
        const newDeviceId = arg.payload.video.deviceId.exact;
        if (pair.captureDeviceId !== newDeviceId) {
          pair.captureDeviceId = newDeviceId;
          deviceIdChanged = true;
        }
        saveFlag = true;
      }
      if (pair && arg.payload?.video?.width && arg.payload?.video?.height) {
        pair.captureWidth = arg.payload.video.width;
        pair.captureHeight = arg.payload.video.height;
        saveFlag = true;
      }

      if (deviceIdChanged) rebuildMenus();

      // Forward to the target window when visible; show it if explicitly requested.
      if (targetWin?.isVisible()) {
        targetWin.webContents.send("shared-window-channel", arg);
      }
      if (arg.payload?.showDisplayWindow && targetWin && !targetWin.isVisible()) {
        targetWin.show();
        targetWin.webContents.send("shared-window-channel", arg);
      }
    } else if (arg.type && arg.type === "set-transparency") {
      saveFlag = false;
      if (pair && typeof arg.payload === "number") {
        pair.transparency = arg.payload;
        saveFlag = true;
      }
      if (targetWin && !targetWin.isVisible()) targetWin.show();
    } else if (arg.type && arg.type === "set-resolution") {
      const { width, height } = arg.payload;
      if (pair) pair.resolution = `${width}|${height}`;
      saveFlag = true;
    } else if (arg.type && arg.type === "set-border-width") {
      if (pair) pair.border = { ...pair.border, width: arg.payload };
      if (targetWin && !targetWin.isVisible()) targetWin.show();
    } else if (arg.type && arg.type === "set-border-style") {
      if (pair) pair.border = { ...pair.border, style: arg.payload };
      if (targetWin && !targetWin.isVisible()) targetWin.show();
    } else if (arg.type && arg.type === "set-border-color") {
      if (pair) pair.border = { ...pair.border, color: arg.payload };
      if (targetWin && !targetWin.isVisible()) targetWin.show();
    } else if (arg.type && arg.type === "set-control-list") {
      // The device catalog is global. Remove any pair binding to a deleted device. Stream
      // controls are owned by their source, so keep them even if the sender's list is stale.
      arg.payload = [
        ...arg.payload,
        ...(settings.control.deviceList || []).filter(
          (d) => d.managedBy && !arg.payload.some((x) => x.id === d.id)
        ),
      ];
      const remainingIds = new Set(arg.payload.map((d) => d.id));
      let clearedAny = false;
      (settings.pairs || []).forEach((p) => {
        if (p.controlDeviceId && !remainingIds.has(p.controlDeviceId)) {
          disconnectPairControl(p.id, p.controlDeviceId);
          p.controlDeviceId = "";
          clearedAny = true;
          getWindow(p.id)?.webContents?.send("shared-window-channel", {
            type: "set-control-selected",
            payload: "",
          });
        }
      });
      const listChanged = JSON.stringify(settings.control.deviceList) !== JSON.stringify(arg.payload);
      settings.control.deviceList = arg.payload;
      // Aliases may have changed (window titles, Linked Device labels); skip when it's a resend.
      if (listChanged) rebuildMenus();
      if (clearedAny) mainWindow?.webContents?.send("pairs-updated", settings.pairs);
    } else if (arg.type && arg.type === "set-stream-sources") {
      // The stream-source catalog is global; pairs bound to a deleted source are dropped. Tokens
      // never come from the window (Cloud Emulator tokens are added via rce-add-account), and
      // Cloud Emulator sources stay owned by their account (see mergeWindowSources).
      const sources = mergeWindowSources(getStreamSources(), arg.payload);
      // A resend of what's stored needs no save, broadcast or menu rebuild.
      if (JSON.stringify(sources) !== JSON.stringify(getStreamSources())) commitStreamSources(sources);
    } else if (arg.type && arg.type === "set-control-selected") {
      if (pair) {
        const prev = pair.controlDeviceId;
        pair.controlDeviceId = arg.payload;
        if (prev && prev !== arg.payload) disconnectPairControl(pairId, prev);
        connectPairControl(pairId);
      }
    } else if (arg.type && arg.type === "send-adb-key") {
      sendADBKey(arg.payload, pairState.get(pairId)?.controlIp);
    } else if (arg.type && arg.type === "send-adb-text") {
      sendADBText(arg.payload, pairState.get(pairId)?.controlIp);
    } else if (arg.type && arg.type === "send-atv-key") {
      sendATVKey(arg.payload, pairState.get(pairId)?.controlIp);
    } else if (arg.type && arg.type === "send-atv-text") {
      sendATVText(arg.payload, pairState.get(pairId)?.controlIp);
    } else if (arg.type && arg.type === "send-rdk-key") {
      sendRDKKey(arg.payload, [], findRDKDeviceConfig(pairState.get(pairId)?.controlDeviceId));
    } else if (arg.type && arg.type === "send-rdk-text") {
      sendRDKText(arg.payload, findRDKDeviceConfig(pairState.get(pairId)?.controlDeviceId));
    } else if (arg.type && arg.type === "set-adb-path") {
      settings.control.adbPath = arg.payload;
      saveFlag = true;
    } else if (arg.type && arg.type === "set-atv-path") {
      settings.control.atvremotePath = arg.payload;
      saveFlag = true;
    } else if (arg.type && arg.type === "set-audio-enabled") {
      if (pair) pair.audioEnabled = arg.payload;
      saveFlag = true;
    } else if (arg.type && arg.type === "set-show-keystrokes") {
      settings.display.showKeystrokes = arg.payload;
      saveFlag = true;
    } else if (arg.type && arg.type === "set-allow-sleep") {
      settings.display.allowSleep = arg.payload;
      saveFlag = true;
      if (arg.payload) {
        startSleepWatcher();
      } else {
        stopSleepWatcher();
      }
    } else if (arg.type && arg.type === "clear-overlay-image") {
      saveFlag = false;
      targetWin?.webContents?.send("clear-overlay-image");
    } else if (arg.type && arg.type === "set-display-size") {
      saveFlag = false;
      const { width, height } = arg.payload;
      if (targetWin && width && height) {
        if (!targetWin.isVisible()) targetWin.show();
        targetWin.setSize(width, height);
        mainWindow?.webContents?.send("shared-window-channel", {
          type: "window-resized",
          payload: { width, height, pairId },
        });
      }
    }
    if (saveFlag) {
      saveSettings(settings);
    }
    event.returnValue = true;
  });

  ipcMain.on("save-shortcut", (event, shortcut) => {
    settings.display.shortcut = shortcut;
    saveSettings(settings);
    registerShortcut(shortcut);
  });

  // ----- Multi-window pair management (capture+control pairs → Display windows) -----
  ipcMain.on("set-pairs", (event, pairs) => {
    reconcilePairs(pairs);
    rebuildMenus();
    mainWindow?.webContents?.send("pairs-updated", settings.pairs);
  });

  ipcMain.on("toggle-pair-visibility", (event, { pairId, visible } = {}) => {
    togglePairVisibility(pairId, visible);
  });

  ipcMain.on("set-active-pair", (event, pairId) => {
    setActivePair(pairId);
  });

  ipcMain.handle("get-pairs", async () => ({ pairs: settings.pairs, activePairId }));

  // The capture-device list is reported by the Display window(s) on load. Cache it so a
  // late-mounting renderer (e.g. a pair's capture dropdown) can fetch it without waiting
  // for the next broadcast.
  ipcMain.handle("get-capture-devices", async () => captureDevices || []);

  // WebRTC streams: catalog lookup + signaling relay (see stream-signaling.js).
  ipcMain.handle("get-stream-sources", async () => getStreamSources().map(publicSource));
  // Reachability of a source typed into a form (the Simulator's Test/Add). Stored tokens are never
  // looked up for it: Cloud Emulator accounts are checked by rce-add-account / rce-refresh-accounts.
  ipcMain.handle("test-stream-source", async (_e, source) => streamSignaling.testSource({ ...source }));
  ipcMain.handle("stream-start", async (event, deviceId) => {
    const source = findStreamSource(deviceId);
    const sender = event.sender;
    const pairId = senderToPair.get(sender.id);
    if (!source || !pairId) return { ok: false, message: "Stream source not found" };
    streamSignaling.startSession(pairId, withSecret(source), (msg) => {
      // A Cloud Emulator session that failed because the device isn't running reports its status:
      // record it, so the device coming back up counts as a change and reconnects this window.
      if (msg.type === "failure" && msg.deviceStatus) setRceStatus(source.id, msg.deviceStatus);
      if (!sender.isDestroyed()) sender.send("stream-signal", msg);
    });
    return { ok: true, name: source.name };
  });
  // Keys for a stream's built-in control (see syncManagedControls); sent from main because a
  // Cloud Emulator needs its authenticated Device API and the token never reaches a renderer.
  // Keys are sent strictly in order per source (a key-up must never overtake its key-down, and a
  // cold Cloud Emulator lookup is then done once). The backlog is capped so an unreachable
  // device can't build an ever-growing queue of pending requests.
  const MAX_PENDING_STREAM_KEYS = 20;
  const streamKeyQueues = new Map(); // source id -> { tail: Promise, pending: number }
  ipcMain.handle("send-stream-key", (_e, controlIp, key, mod) => {
    const sourceId = String(controlIp || "").slice(STREAM_CONTROL_PREFIX.length);
    const source = getStreamSources().find((src) => src.id === sourceId);
    if (!source) return { ok: false, message: "Stream source not found" };
    const queue = streamKeyQueues.get(sourceId) || { tail: Promise.resolve(), pending: 0 };
    streamKeyQueues.set(sourceId, queue);
    if (queue.pending >= MAX_PENDING_STREAM_KEYS) {
      return { ok: false, message: "The device is not responding" };
    }
    queue.pending++;
    const result = queue.tail.then(async () => {
      try {
        await streamSignaling.sendControlKey(withSecret(source), key, mod);
        return { ok: true };
      } catch (error) {
        return { ok: false, message: error.message };
      } finally {
        queue.pending--;
      }
    });
    queue.tail = result;
    return result;
  });
  ipcMain.on("stream-signal-out", (event, msg) => {
    const pairId = senderToPair.get(event.sender.id);
    if (pairId) streamSignaling.relayFromWindow(pairId, msg);
  });
  ipcMain.on("stream-stop", (event) => {
    const pairId = senderToPair.get(event.sender.id);
    if (pairId) streamSignaling.stopSession(pairId);
  });

  // ----- Video tab: Cloud Emulator accounts --------------------------------------------------

  // Tokens being added right now, so a double submit can't create the account twice.
  const addingTokens = new Set();
  ipcMain.handle("rce-add-account", async (_e, { token, label, apiUrl } = {}) => {
    const plain = String(token || "").trim();
    if (!plain) return { ok: false, message: "Paste a personal access token." };
    if (addingTokens.has(plain) || findAccountByToken(getRceAccounts(), plain, unsealToken)) {
      return { ok: false, message: "That token is already added." };
    }
    addingTokens.add(plain);
    try {
      return await addAccount(plain, label, apiUrl);
    } finally {
      addingTokens.delete(plain);
    }
  });
  const addAccount = async (plain, label, apiUrl) => {
    let devices;
    try {
      devices = await streamSignaling.listRceDevices({ token: plain, apiUrl: apiUrl || "" });
    } catch (error) {
      return { ok: false, message: error.message };
    }
    const stored = sealTokenWithConsent(plain);
    if (stored === null) return { ok: false, message: "Not saved: the token can't be stored securely on this computer." };
    const account = {
      id: newId("acct"),
      label: String(label || "").trim() || defaultAccountLabel(getRceAccounts().length),
      token: stored,
      tail: tokenTail(plain),
      ...(apiUrl ? { apiUrl: String(apiUrl).trim() } : {}),
    };
    settings.rce = { ...(settings.rce || {}), accounts: [...getRceAccounts(), account] };
    const { sources, addedCount } = applyAccountDevices(getStreamSources(), account, devices, () => newId("rce"));
    commitStreamSources(sources);
    return { ok: true, account: publicAccount(account), deviceCount: addedCount };
  };

  // Refresh one account (accountId) or all of them (see refreshRceAccounts). Runs when the
  // settings window is shown (at most once a minute) and from the refresh buttons.
  ipcMain.handle("rce-refresh-accounts", async (_e, accountId) =>
    refreshRceAccounts(accountId ? [accountId] : undefined)
  );

  // Starting a shut-down Cloud Emulator device (see promptRceStart). `deviceId` is "stream:<id>".
  ipcMain.handle("rce-device-status", async (_e, deviceId) => ({ status: await freshRceStatus(deviceId) }));
  ipcMain.handle("rce-start-options", async (_e, deviceId) => {
    const src = findStreamSource(deviceId);
    if (src?.type !== "rce") return { ok: false, message: "Cloud Emulator device not found" };
    try {
      const options = await streamSignaling.rceStartOptions(withSecret(src));
      setRceStatus(src.id, options.status);
      return { ok: true, ...options };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  });
  ipcMain.handle("rce-start-device", async (_e, { deviceId, firmwareId, snapshotId, maxRuntime } = {}) => {
    const src = findStreamSource(deviceId);
    if (src?.type !== "rce") return { ok: false, message: "Cloud Emulator device not found" };
    try {
      const { status } = await streamSignaling.startRceDevice(withSecret(src), { firmwareId, snapshotId, maxRuntime });
      setRceStatus(src.id, status);
      scheduleRceStatusRefresh(RCE_STARTING_REFRESH_MS);
      // A window already showing this device (it failed as shut down) connects again; it waits
      // for the device to finish starting.
      restartStreamWindow(deviceId);
      return { ok: true, status };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  });

  ipcMain.handle("rce-rename-account", async (_e, { accountId, label } = {}) => {
    const account = renameAccount(settings, accountId, label);
    if (!account) return { ok: false, message: "Enter a name for the account." };
    saveSettings(settings);
    mainWindow?.webContents?.send("rce-accounts-updated", publicAccounts());
    return { ok: true, account: publicAccount(account) };
  });

  ipcMain.handle("rce-remove-account", async (_e, accountId) => {
    removeAccount(settings, accountId);
    commitStreamSources(getStreamSources());
    return { ok: true };
  });

  // ----- Video/Control tabs: discovery ---------------------------------------------------------
  // A BrightScript Simulator on this computer shows up in Choose video without being typed in.
  ipcMain.handle("detect-simulator", async () => {
    const local = { type: "sim", host: "localhost", port: SIM_DEFAULT_PORT };
    const probe = await streamSignaling.testSource(local);
    // Any web server can answer /config with JSON; the simulator's remote screen reports its ECP.
    const cfg = probe?.config;
    const looksLikeSimulator = cfg && typeof cfg === "object" && ("ecpPort" in cfg || "ecpEnabled" in cfg);
    if (!probe?.ok || !looksLikeSimulator) return { found: false };
    if (!getStreamSources().some((s) => s.type === "sim" && simulatorKey(s) === simulatorKey(local))) {
      commitStreamSources([
        ...getStreamSources(),
        {
          ...local,
          id: newId("sim"),
          name: "BrightScript Simulator",
          ...(probe.config?.ecpPort ? { ecpPort: Number(probe.config.ecpPort) } : {}),
          chosen: false,
        },
      ]);
    }
    return { found: true };
  });

  // Reachability of control devices: { [id]: true | false | null } (null = can't tell, e.g. an
  // Apple TV addressed by UUID). A TCP connect to the protocol's port is enough to say "online".
  const CONTROL_PORTS = { ecp: 8060, adb: 5555 };
  const canConnect = (host, port, timeout = 1500) =>
    new Promise((resolve) => {
      const socket = net.connect({ host, port });
      const finish = (ok) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeout, () => finish(false));
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
  ipcMain.handle("check-control-devices", async (_e, devices = []) => {
    const results = await Promise.all(
      devices.map(async (d) => {
        const [addr = "", proto = ""] = String(d.id || "").split("|");
        const host = d.ipAddress || addr.split(":")[0];
        const port = proto === "rdk" ? Number(d.port) || 9998 : CONTROL_PORTS[proto];
        if (!port || !net.isIP(host)) return [d.id, null];
        return [d.id, await canConnect(host, port)];
      })
    );
    return Object.fromEntries(results);
  });

  // Capture devices unchecked in Choose video (streams carry their own `chosen` flag).
  ipcMain.on("set-video-selection", (_e, { hiddenCaptureIds } = {}) => {
    settings.video = { ...(settings.video || {}), hiddenCaptureIds: [...new Set(hiddenCaptureIds || [])] };
    saveSettings(settings);
    rebuildMenus();
  });

  ipcMain.on("save-launch-app-at-login", (event, launchAppAtLogin) => {
    settings.display.launchAppAtLogin = launchAppAtLogin;
    saveSettings(settings);
    if (launchAppAtLogin) {
      appLauncher.enable();
    } else {
      appLauncher.disable();
    }
  });

  ipcMain.on("save-show-settings-on-start", (event, showSettingsOnStart) => {
    settings.display.showSettingsOnStart = showSettingsOnStart;
    saveSettings(settings);
  });

  // Toggle between single-window and multi-window modes. Switching to single mode collapses
  // to the active window (closing the rest); switching to multi mode just unlocks adding more.
  ipcMain.on("set-single-window-mode", (event, single) => {
    settings.display = settings.display || {};
    settings.display.singleWindowMode = !!single;
    if (single) {
      enforceSingleWindowInvariant();
      // Close every window except the active one.
      for (const id of [...pairWindows.keys()]) {
        if (id !== activePairId) closePair(id);
      }
      // Ensure the active pair's window is open if it should be visible.
      const active = getActivePair();
      if (active && active.visible !== false && !getWindow(active.id)) openPair(active);
    }
    saveSettings(settings);
    mainWindow?.webContents?.send("pairs-updated", settings.pairs);
    mainWindow?.webContents?.send("single-window-mode-changed", !!single);
    rebuildMenus();
  });

  ipcMain.on("save-always-on-top", (event, alwaysOnTop, pairId = activePairId) => {
    const pair = getPair(pairId);
    if (pair) {
      pair.alwaysOnTop = alwaysOnTop;
      saveSettings(settings);
    }

    const win = getWindow(pairId);
    if (win) {
      // Show the window so the user can see the always-on-top behavior change.
      if (!win.isVisible()) win.show();
      setAlwaysOnTop(alwaysOnTop, win);
    } else {
      updateAlwaysOnTopMenuItem(alwaysOnTop);
    }

    // Broadcast the change to the React UI
    mainWindow.webContents.send("update-always-on-top", { value: alwaysOnTop, pairId });
    mainWindow?.webContents?.send("pairs-updated", settings.pairs);
  });

  ipcMain.on("save-audio-enabled", (event, audioEnabled, pairId = activePairId) => {
    const pair = getPair(pairId);
    if (pair) {
      pair.audioEnabled = audioEnabled;
      saveSettings(settings);
    }

    // Update all menu items to reflect the new state
    updateEnableAudioMenuItem(audioEnabled);

    // Forward to the pair's Display window so it toggles its stream audio.
    getWindow(pairId)?.webContents?.send("shared-window-channel", {
      type: "set-audio-enabled",
      payload: audioEnabled,
    });

    // Broadcast the change to the React UI
    mainWindow.webContents.send("update-audio-enabled", { value: audioEnabled, pairId });
    mainWindow?.webContents?.send("pairs-updated", settings.pairs);
  });

  ipcMain.on("save-dark-mode", (event, darkMode) => {
    settings.display.darkMode = darkMode;
    saveSettings(settings);
  });

  ipcMain.on("save-check-for-updates", (event, checkForUpdates) => {
    settings.display.autoUpdate = checkForUpdates;
    saveSettings(settings);
    // Start/stop the scheduled checks live so toggling the option takes effect
    // immediately instead of only on the next launch.
    startUpdateChecks();
  });

  // Manual "Check for Updates" triggered from a menu — always runs (even in dev)
  // and gives the user feedback when there is nothing to download.
  ipcMain.on("check-for-updates", () => {
    checkForUpdates(settings, true).catch((error) => {
      console.error("Error checking for updates:", error);
    });
  });

  ipcMain.on("save-show-in-dock", (event, showInDock) => {
    settings.display.showInDock = showInDock;
    saveSettings(settings);

    // Find the main window
    const mainWindow = BrowserWindow.getAllWindows().find((win) =>
      win.webContents.getURL().includes("index.html")
    );

    if (!mainWindow) {
      return;
    }

    // Toggle dock/tray mode
    toggleDockIcon(showInDock, mainWindow, getActiveWindow(), packageInfo);

    // A freshly created tray is built without device data; populate it (and refresh the
    // app menu) so the Display Windows submenu reflects the current capture devices.
    rebuildMenus();

    // If switching to menubar mode (unchecking), ensure window stays visible
    if (!showInDock) {
      mainWindow?.show();
      mainWindow?.focus();
    }
  });

  ipcMain.on("toggle-fullscreen-window", (event) => {
    const win = getWindow(pairForEvent(event)) || getActiveWindow();
    if (win) toggleFullScreen(win);
  });

  ipcMain.on("open-settings-from-display", (event) => {
    if (!mainWindow) {
      return;
    }
    mainWindow.webContents?.send("open-display-tab");
    mainWindow.show();
    mainWindow.focus();
  });

  ipcMain.on("open-display-devtools", (event) => {
    const win = getWindow(pairForEvent(event)) || getActiveWindow();
    if (!win) {
      return;
    }
    openDevTools(win);
  });

  ipcMain.on("show-context-menu", (event) => {
    const ctxPairId = pairForEvent(event) || activePairId;
    const win = getWindow(ctxPairId) || getActiveWindow();
    const menu = createContextMenu(
      mainWindow,
      win,
      packageInfo,
      recordingPairs.has(ctxPairId),
      getAllSources(),
      settings,
      isScriptRecording,
      isScriptPlaying,
      switchControlDevice
    );
    menu.popup({ window: win || undefined });
  });

  // Reusable function for loading and sending image data to a specific pair's Display
  // window (the Overlay tab is per-window). Falls back to the active window if no pair given.
  const loadAndSendImage = (imagePath, pairId) => {
    try {
      const imageData = fs.readFileSync(imagePath, { encoding: "base64" });
      // Detect image type from file extension
      const ext = imagePath.toLowerCase().split(".").pop();
      let mimeType = "image/png"; // default
      if (ext === "jpg" || ext === "jpeg") {
        mimeType = "image/jpeg";
      } else if (ext === "webp") {
        mimeType = "image/webp";
      }
      const win = getWindow(pairId) || getActiveWindow();
      win?.webContents?.send("image-loaded", `data:${mimeType};base64,${imageData}`);
      return true;
    } catch (error) {
      console.error("Error loading image:", error);
      return false;
    }
  };

  ipcMain.handle("select-adb-path", async (event, currentPath) => {
    resetFramelessWindow();
    const result = await dialog.showOpenDialog({
      properties: ["openFile"],
      defaultPath: currentPath ? path.dirname(currentPath) : undefined,
    });
    if (result.canceled) {
      return null;
    } else {
      const adbPath = result.filePaths[0];
      settings.control.adbPath = adbPath;
      return adbPath;
    }
  });

  ipcMain.handle("test-rdk-connection", async (event, { host, port, token } = {}) => {
    return testRDKConnection({ host, port, token });
  });

  ipcMain.handle("launch-rdk-app", async (event, { client, uri } = {}) => {
    try {
      const target = findRDKDeviceConfig(pairState.get(activePairId)?.controlDeviceId);
      const result = await launchRDKApp(client, uri, target);
      return { success: true, result };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle("discover-roku-devices", async (event, timeoutMs) => {
    try {
      const devices = await discoverRokuDevices(timeoutMs);
      return { success: true, devices };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle("select-atv-path", async (event, currentPath) => {
    resetFramelessWindow();
    const result = await dialog.showOpenDialog({
      properties: ["openFile"],
      defaultPath: currentPath ? path.dirname(currentPath) : undefined,
    });
    if (result.canceled) {
      return null;
    } else {
      const atvremotePath = result.filePaths[0];
      settings.control.atvremotePath = atvremotePath;
      return atvremotePath;
    }
  });

  // Generic directory selection handler
  const createDirectorySelector = (title) => async () => {
    resetFramelessWindow();
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory"],
      title: title,
    });
    return result.canceled ? null : result.filePaths[0];
  };

  ipcMain.handle(
    "select-screenshot-path",
    createDirectorySelector("Select Default Screenshot Save Location")
  );
  ipcMain.handle(
    "select-recording-path",
    createDirectorySelector("Select Default Recording Save Location")
  );

  ipcMain.handle("load-image", async (event, pairId) => {
    resetFramelessWindow();
    const result = await dialog.showOpenDialog({
      properties: ["openFile"],
      filters: [{ name: "Images", extensions: ["jpg", "png", "webp"] }],
    });
    if (result.canceled) {
      return "";
    } else {
      const imagePath = result.filePaths[0];
      const success = loadAndSendImage(imagePath, pairId);
      return success ? imagePath : "";
    }
  });

  ipcMain.handle("load-settings", async () => {
    // Never hand stream access tokens to a renderer.
    return {
      ...settings,
      streams: { ...(settings.streams || {}), sources: getStreamSources().map(publicSource) },
      rce: { ...(settings.rce || {}), accounts: publicAccounts() },
    };
  });

  ipcMain.handle("get-package-info", async () => {
    return packageInfo;
  });

  ipcMain.handle("get-largest-display-size", async () => {
    const displays = screen.getAllDisplays();
    let largestDisplay = displays[0];
    let largestArea = largestDisplay.size.width * largestDisplay.size.height;

    for (const display of displays) {
      const area = display.size.width * display.size.height;
      if (area > largestArea) {
        largestArea = area;
        largestDisplay = display;
      }
    }

    return {
      width: largestDisplay.size.width,
      height: largestDisplay.size.height,
    };
  });

  // Handler for saving overlay recent files
  ipcMain.on("save-overlay-recent-files", (event, recentFiles) => {
    if (!settings.overlay) {
      settings.overlay = {};
    }
    settings.overlay.recentFiles = recentFiles;
    saveSettings(settings);
  });

  // Handler for saving overlay image path
  ipcMain.on("save-overlay-image-path", (event, imagePath) => {
    if (!settings.overlay) {
      settings.overlay = {};
    }
    settings.overlay.imagePath = imagePath;
    saveSettings(settings);
  });

  // Handler for saving overlay opacity
  ipcMain.on("save-overlay-opacity", (event, opacity) => {
    if (!settings.overlay) {
      settings.overlay = {};
    }
    settings.overlay.opacity = parseFloat(opacity);
    saveSettings(settings);
  });

  // Handler for checking if file exists
  ipcMain.handle("check-file-exists", async (event, filePath) => {
    try {
      await fs.promises.access(filePath, fs.constants.F_OK);
      return true;
    } catch (error) {
      return false;
    }
  });

  // Handler for showing message box dialogs
  ipcMain.handle("show-message-box", async (event, options) => {
    resetFramelessWindow();
    const result = await dialog.showMessageBox(mainWindow, options);
    return result;
  });

  // Handler for loading image by path (unified for both file dialog and recent files)
  ipcMain.handle("load-image-by-path", async (event, imagePath, pairId) => {
    return loadAndSendImage(imagePath, pairId);
  });

  // Save video recording dialog
  ipcMain.handle("save-video-dialog", async (event, filename, bufferData, format) => {
    try {
      const defaultPath = settings.files?.recordingPath
        ? path.join(settings.files.recordingPath, filename)
        : path.join(os.homedir(), isMacOS ? "Movies" : "Videos", filename);
      resetFramelessWindow();
      // Build filters based on the actual recorded format to prevent content/extension mismatch
      const filters = [];
      if (format === "webm") {
        filters.push({ name: "WebM Files", extensions: ["webm"] });
      } else {
        filters.push({ name: "MP4 Files", extensions: ["mp4"] });
      }
      filters.push({ name: "All Files", extensions: ["*"] });
      const result = await dialog.showSaveDialog(getActiveWindow() || mainWindow, {
        title: "Save Video Recording",
        defaultPath: defaultPath,
        filters,
      });

      if (!result.canceled && result.filePath) {
        // Convert the received data to a proper Buffer
        const buffer = Buffer.from(bufferData);
        await fs.promises.writeFile(result.filePath, buffer);
        return { success: true, filePath: result.filePath };
      } else {
        return { success: false, canceled: true };
      }
    } catch (error) {
      console.error("Error saving video file:", error);
      return { success: false, error: error.message };
    }
  });

  // Recording state management — tracked per pair (each Display window records its own
  // stream to its own file), keyed by the sending window.
  ipcMain.on("recording-state-changed", (event, isRecording) => {
    const pairId = pairForEvent(event) || activePairId;
    if (isRecording) recordingPairs.add(pairId);
    else recordingPairs.delete(pairId);
    rebuildMenus();
  });

  // Show screenshot save dialog (returns the chosen file path without writing data)
  ipcMain.handle("show-screenshot-dialog", async (event, filename) => {
    try {
      const defaultPath = settings.files?.screenshotPath
        ? path.join(settings.files.screenshotPath, filename)
        : path.join(os.homedir(), "Pictures", filename);
      resetFramelessWindow();
      const result = await dialog.showSaveDialog(getActiveWindow() || mainWindow, {
        title: "Save Screenshot",
        defaultPath: defaultPath,
        filters: [
          { name: "PNG Files", extensions: ["png"] },
          { name: "JPEG Files", extensions: ["jpg", "jpeg"] },
          { name: "All Files", extensions: ["*"] },
        ],
      });

      if (!result.canceled && result.filePath) {
        return { canceled: false, filePath: result.filePath };
      } else {
        return { canceled: true };
      }
    } catch (error) {
      console.error("Error showing screenshot dialog:", error);
      return { canceled: true, error: error.message };
    }
  });

  // Write screenshot file (receives raw buffer data and the target path)
  ipcMain.handle("write-screenshot-file", async (event, filePath, bufferData) => {
    try {
      const buffer = Buffer.from(bufferData);
      await fs.promises.writeFile(filePath, buffer);
      return { success: true, filePath };
    } catch (error) {
      console.error("Error saving screenshot file:", error);
      return { success: false, error: error.message };
    }
  });

  // Script recording controls — single-active, routed to the active Display window.
  ipcMain.on("start-script-recording", () => {
    if (!isScriptRecording) {
      const win = getActiveWindow();
      if (win && !win.isVisible()) win.show();
      isScriptRecording = true;
      updateScriptRecordingMenuItems(isScriptRecording || isScriptPlaying, isScriptRecording, isScriptPlaying);
      mainWindow?.webContents.send("script-recording-state-changed", true);
      win?.webContents.send("start-script-recording");
    }
  });

  ipcMain.on("stop-script-recording", () => {
    if (isScriptRecording) {
      // Broadcast — only the window currently recording acts on it.
      getDisplayWindows().forEach((win) => win.webContents.send("stop-script-recording"));
    }
  });

  ipcMain.on("script-recording-state-changed", (event, recording) => {
    isScriptRecording = recording;
    updateScriptRecordingMenuItems(isScriptRecording || isScriptPlaying, isScriptRecording, isScriptPlaying);
    mainWindow?.webContents.send("script-recording-state-changed", recording);
  });

  // ----------------------------- MCP server integration -----------------------------
  // Request/response RPC to the display window (renderer) for operations that must run there
  // (canvas screenshot, MediaRecorder, key/text sending). Reuses render.js internals.
  const mcpPendingRpc = new Map();
  let mcpRpcSeq = 0;
  function callDisplay(action, params = {}, pairId = activePairId) {
    return new Promise((resolve, reject) => {
      const win = getWindow(pairId) || getActiveWindow();
      if (!win) {
        reject(new Error("Display window is not available."));
        return;
      }
      const requestId = `rpc_${++mcpRpcSeq}`;
      const timeout = setTimeout(() => {
        if (mcpPendingRpc.has(requestId)) {
          mcpPendingRpc.delete(requestId);
          reject(new Error(`Display did not respond to "${action}" in time.`));
        }
      }, 20000);
      mcpPendingRpc.set(requestId, { resolve, reject, timeout });
      win.webContents.send("mcp-rpc-request", { requestId, action, params });
    });
  }
  ipcMain.on("mcp-rpc-response", (event, { requestId, result, error }) => {
    const pending = mcpPendingRpc.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    mcpPendingRpc.delete(requestId);
    if (error) pending.reject(new Error(error));
    else pending.resolve(result);
  });

  // Shared script playback used by both the run-script IPC and the MCP run_script tool.
  const mcpPendingScripts = new Map();
  function startScriptPlayback(scriptId, pairId = activePairId) {
    if (isScriptRecording || isScriptPlaying) return false;
    const script = settings.scripts?.find((s) => s.id === scriptId);
    if (!script) return false;
    const win = getWindow(pairId) || getActiveWindow();
    if (win && !win.isVisible()) win.show();
    isScriptPlaying = true;
    updateScriptRecordingMenuItems(isScriptRecording || isScriptPlaying, isScriptRecording, isScriptPlaying);
    mainWindow?.webContents.send("script-playback-started", script.id);
    win?.webContents.send("play-script", {
      id: script.id,
      steps: script.steps,
      controlType: script.controlType,
    });
    return true;
  }

  function mcpTimestamp() {
    const now = new Date();
    const datePart = now.toLocaleDateString("en-CA");
    const timePart = now.toLocaleTimeString("en-CA", { hour12: false }).replace(/:/g, "");
    return `${datePart}-${timePart}`;
  }

  // Non-interactive video save (no dialog) used when recording is driven via MCP.
  ipcMain.handle("save-video-direct", async (event, filename, bufferData) => {
    try {
      const dir = settings.files?.recordingPath || path.join(os.homedir(), isMacOS ? "Movies" : "Videos");
      const filePath = path.join(dir, filename);
      await fs.promises.writeFile(filePath, Buffer.from(bufferData));
      return { success: true, filePath };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // Context object handed to the MCP tool handlers — the only bridge into main state.
  const mcpCtx = {
    getSettings: () => settings,
    getAuthToken: () => settings.mcp?.token || "",
    getSettingsSnapshot: () => redactSettings(settings),
    getAppInfo: () => ({
      name: packageInfo.name,
      version: packageInfo.version,
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      mcp: { running: isMcpRunning(), port: getMcpPort() },
    }),
    // List the live Display windows (pairs) so an MCP agent can target one explicitly.
    listWindows: () =>
      (settings.pairs || []).map((p) => {
        const cap = getAllSources().find((d) => d.deviceId === p.captureDeviceId);
        const win = getWindow(p.id);
        return {
          pairId: p.id,
          captureDeviceId: p.captureDeviceId || "",
          captureLabel: cap?.label || "",
          controlDeviceId: p.controlDeviceId || "",
          visible: !!win && win.isVisible(),
          active: p.id === activePairId,
        };
      }),
    // Device control — `deviceId` optionally targets a specific window's device.
    getCurrentDevice: (deviceId) => {
      const pairId = pairIdForDeviceId(deviceId);
      const id = deviceId || getPair(pairId)?.controlDeviceId || "";
      const [ip = "", type = ""] = id ? id.split("|") : [];
      let connected = false;
      if (type === "adb") connected = isADBConnected(ip);
      else if (type === "atv") connected = isATVConnected(ip);
      else if (type === "rdk") {
        const cfg = findRDKDeviceConfig(id);
        connected = cfg ? isRDKConnected(cfg.host, cfg.port) : false;
      } else if (type === "ecp") connected = !!ip;
      return { id, ip, type, connected, pairId };
    },
    // Only devices checked on the Control tab (unchecked ones are hidden there and in the menus).
    listDevices: () => {
      const activeControl = getActivePair()?.controlDeviceId;
      return (settings.control.deviceList || []).filter((d) => d.chosen !== false).map((d) => ({
        id: d.id,
        name: d.alias || "",
        deviceType: d.type || "",
        ipAddress: d.ipAddress || (d.id ? d.id.split("|")[0] : ""),
        protocol: d.id ? d.id.split("|")[1] : "",
        selected: d.id === activeControl,
      }));
    },
    selectDevice: (deviceId) => {
      const device = (settings.control.deviceList || []).find((d) => d.id === deviceId && d.chosen !== false);
      if (!device) throw new Error(`Unknown device id: ${deviceId}`);
      const bound = (settings.pairs || []).find((p) => p.controlDeviceId === deviceId);
      if (isSingleWindowMode()) {
        // One window only: switch it to the bound device's capture card, or relink the
        // current window's control if no capture card is bound to this device yet.
        if (bound?.captureDeviceId) {
          switchToWindow(bound.captureDeviceId);
        } else {
          switchControlDevice(deviceId, activePairId);
        }
      } else if (bound) {
        // Multi-window: a window already shows this device — just make it the active target.
        setActivePair(bound.id);
      } else {
        switchControlDevice(deviceId, activePairId);
      }
      return mcpCtx.getCurrentDevice(deviceId);
    },
    launchApp: async ({ client, uri, deviceId } = {}) => {
      const pairId = mcpActionPairId(deviceId);
      const st = pairState.get(pairId);
      if (st?.controlType !== "rdk") {
        throw new Error("launch_app is only supported on RDK (Xumo) devices.");
      }
      if (!client) {
        throw new Error("client is required.");
      }
      const result = await launchRDKApp(client, uri, findRDKDeviceConfig(st.controlDeviceId));
      return { launched: client, uri: uri || null, result };
    },
    sendKey: async (nativeKey, mod, deviceId) => {
      const pairId = mcpActionPairId(deviceId);
      if (!getPair(pairId)?.controlDeviceId) {
        throw new Error("No control device selected. Use select_device first.");
      }
      await callDisplay("send-key", { key: nativeKey, mod }, pairId);
      return { sent: nativeKey };
    },
    sendText: async (text, deviceId) => {
      const pairId = mcpActionPairId(deviceId);
      if (!getPair(pairId)?.controlDeviceId) {
        throw new Error("No control device selected. Use select_device first.");
      }
      await callDisplay("send-text", { text }, pairId);
      return { sent: text };
    },
    // Capture & recording
    listCaptureDevices: () =>
      getAllSources().map((d) => ({ deviceId: d.deviceId, label: d.label, kind: d.kind || "capture" })),
    selectCaptureDevice: (deviceId) => {
      const found = getAllSources().find((d) => d.deviceId === deviceId);
      if (!found) throw new Error(`Unknown capture device id: ${deviceId}`);
      mainWindow?.webContents?.send("update-capture-device", deviceId);
      return { deviceId: found.deviceId, label: found.label };
    },
    takeScreenshot: async ({ save = true, deviceId } = {}) => {
      const pairId = mcpActionPairId(deviceId);
      const dataUrl = await callDisplay("capture-screenshot", {}, pairId);
      if (!dataUrl || typeof dataUrl !== "string") {
        throw new Error("No video frame available to capture.");
      }
      const base64 = dataUrl.replace(/^data:image\/[a-z]+;base64,/, "");
      let filePath = null;
      if (save) {
        const dir = settings.files?.screenshotPath || path.join(os.homedir(), "Pictures");
        filePath = path.join(dir, `carabiner-${mcpTimestamp()}.png`);
        await fs.promises.writeFile(filePath, Buffer.from(base64, "base64"));
      }
      return { base64, mimeType: "image/png", filePath };
    },
    startRecording: async ({ filenamePrefix, deviceId } = {}) => {
      await callDisplay("start-recording", { filenamePrefix }, mcpActionPairId(deviceId));
      return { recording: true };
    },
    stopRecording: async ({ deviceId } = {}) =>
      callDisplay("stop-recording", {}, mcpActionPairId(deviceId)),
    // Scripts
    listScripts: () =>
      (settings.scripts || []).map((s) => ({
        id: s.id,
        name: s.name,
        controlType: s.controlType,
        stepCount: s.steps?.length || 0,
      })),
    getScripts: () => settings.scripts || [],
    runScript: (scriptId, deviceId) =>
      new Promise((resolve, reject) => {
        if (isScriptRecording || isScriptPlaying) {
          reject(new Error("Busy: a script is already recording or playing."));
          return;
        }
        const script = settings.scripts?.find((s) => s.id === scriptId);
        if (!script) {
          reject(new Error(`Unknown script id: ${scriptId}`));
          return;
        }
        mcpPendingScripts.set(scriptId, resolve);
        let pairId;
        try {
          pairId = mcpActionPairId(deviceId);
        } catch (err) {
          mcpPendingScripts.delete(scriptId);
          reject(err);
          return;
        }
        if (!startScriptPlayback(scriptId, pairId)) {
          mcpPendingScripts.delete(scriptId);
          reject(new Error("Failed to start script playback."));
        }
      }),
    stopScript: () => {
      getDisplayWindows().forEach((win) => win.webContents.send("stop-script"));
      return { stopped: true };
    },
    createScript: ({ name, controlType, steps }) => {
      if (!settings.scripts) settings.scripts = [];
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
      const script = {
        id,
        name: (name && name.trim()) || `Script ${settings.scripts.length + 1}`,
        controlType,
        steps: (steps || []).map((s) => ({ key: s.key, mod: s.mod ?? 0, delay: s.delay ?? 0 })),
      };
      settings.scripts.push(script);
      saveSettings(settings);
      mainWindow?.webContents.send("shared-window-channel", { type: "scripts-updated", payload: settings.scripts });
      updateScriptsSubmenu(settings.scripts, mainWindow, getActiveWindow(), packageInfo, settings);
      return { id: script.id, name: script.name, controlType: script.controlType, stepCount: script.steps.length };
    },
    deleteScript: (scriptId) => {
      const before = settings.scripts?.length || 0;
      settings.scripts = (settings.scripts || []).filter((s) => s.id !== scriptId);
      saveSettings(settings);
      mainWindow?.webContents.send("shared-window-channel", { type: "scripts-updated", payload: settings.scripts });
      updateScriptsSubmenu(settings.scripts, mainWindow, getActiveWindow(), packageInfo, settings);
      return { deleted: before !== settings.scripts.length };
    },
    // Display window — `deviceId` optionally targets a specific window/pair.
    showDisplay: ({ deviceId } = {}) => {
      const pairId = pairIdForDeviceId(deviceId);
      if (isSingleWindowMode()) {
        // One window only: showing a device means switching the single window to it
        // (rather than opening a second window).
        const pair = getPair(pairId);
        if (pair?.captureDeviceId) switchToWindow(pair.captureDeviceId);
        return { visible: true };
      }
      togglePairVisibility(pairId, true);
      return { visible: true };
    },
    hideDisplay: ({ deviceId } = {}) => {
      // In single-window mode only the one (active) window can be hidden.
      const pairId = isSingleWindowMode() ? activePairId : pairIdForDeviceId(deviceId);
      togglePairVisibility(pairId, false);
      return { visible: false };
    },
    toggleFullscreen: ({ deviceId } = {}) => {
      const win = getWindow(mcpActionPairId(deviceId));
      if (win) toggleFullScreen(win);
      return { fullscreen: !!win && win.isFullScreen() };
    },
    toggleOnTop: ({ deviceId } = {}) => {
      const pairId = mcpActionPairId(deviceId);
      const pair = getPair(pairId);
      const newVal = !(pair?.alwaysOnTop !== false);
      if (pair) {
        pair.alwaysOnTop = newVal;
        saveSettings(settings);
      }
      const win = getWindow(pairId);
      if (win) {
        if (!win.isVisible()) win.show();
        setAlwaysOnTop(newVal, win);
      }
      mainWindow?.webContents?.send("update-always-on-top", { value: newVal, pairId });
      return { onTop: newVal };
    },
  };

  ipcMain.handle("save-mcp-config", async (event, config) => {
    settings.mcp = {
      enabled: !!config.enabled,
      port: Number(config.port) || 7734,
      token: typeof config.token === "string" ? config.token : "",
    };
    saveSettings(settings);
    await stopMcpServer();
    if (settings.mcp.enabled) {
      return startMcpServer(mcpCtx);
    }
    return { running: false, port: settings.mcp.port };
  });

  ipcMain.handle("get-mcp-status", async () => ({ running: isMcpRunning(), port: getMcpPort() }));

  if (settings.mcp?.enabled) {
    startMcpServer(mcpCtx).then((status) => {
      if (status.error) log.error("[MCP] Failed to start MCP server:", status.error);
    });
  }

  ipcMain.on("save-script", (event, script) => {
    if (!settings.scripts) settings.scripts = [];
    script.name = `Script ${settings.scripts.length + 1}`;
    settings.scripts.push(script);
    saveSettings(settings);
    isScriptRecording = false;
    updateScriptRecordingMenuItems(isScriptRecording || isScriptPlaying, isScriptRecording, isScriptPlaying);
    mainWindow?.webContents.send("script-recording-state-changed", false);
    mainWindow?.webContents.send("shared-window-channel", {
      type: "scripts-updated",
      payload: settings.scripts,
    });
    updateScriptsSubmenu(settings.scripts, mainWindow, getActiveWindow(), packageInfo, settings);
    const tray = getTray();
    if (tray) {
      createTrayMenu(mainWindow, getActiveWindow(), packageInfo, getAllSources(), settings, isActiveRecording(), switchControlDevice);
    }
  });

  ipcMain.on("run-script", (event, scriptId, pairId) => {
    startScriptPlayback(scriptId, pairId || activePairId);
  });

  ipcMain.on("stop-script", () => {
    getDisplayWindows().forEach((win) => win.webContents.send("stop-script"));
  });

  ipcMain.on("script-playback-done", (event, scriptId) => {
    isScriptPlaying = false;
    updateScriptRecordingMenuItems(isScriptRecording || isScriptPlaying, isScriptRecording, isScriptPlaying);
    mainWindow?.webContents.send("script-playback-done", scriptId);
    // Resolve any pending MCP run_script promise waiting on this script.
    const pending = mcpPendingScripts.get(scriptId);
    if (pending) {
      mcpPendingScripts.delete(scriptId);
      pending({ id: scriptId, completed: true });
    }
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
  app.on("before-quit", () => {
    isQuitting = true;
    stopSleepWatcher();
    stopUpdateChecks();
    stopRceStatusRefresh();
    streamSignaling.stopAll();
    if (isMcpRunning()) {
      stopMcpServer();
    }
    // Tear down every control connection (no-arg disconnect clears all targets).
    disconnectADB();
    disconnectATV();
    disconnectRDK();
    if (isScriptRecording) {
      getDisplayWindows().forEach((win) => win.webContents.send("discard-script-recording"));
    }
  });
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
});

app.on("window-all-closed", () => {
  if (!isMacOS) {
    app.quit();
  }
});

// Handler for saving screenshot path
ipcMain.on("save-screenshot-path", (event, screenshotPath) => {
  if (!settings.files) {
    settings.files = {};
  }
  settings.files.screenshotPath = screenshotPath;
  saveSettings(settings);
});

// Handler for saving recording path
ipcMain.on("save-recording-path", (event, recordingPath) => {
  if (!settings.files) {
    settings.files = {};
  }
  settings.files.recordingPath = recordingPath;
  saveSettings(settings);
});

// Handler for saving recording format
ipcMain.on("save-recording-format", (event, recordingFormat) => {
  if (!settings.files) {
    settings.files = {};
  }
  settings.files.recordingFormat = recordingFormat;
  saveSettings(settings);
});

// Forward renderer-process log calls to the main-process logger
ipcMain.on("renderer-log", (event, level, ...args) => {
  const fn = typeof log[level] === "function" ? log[level] : log.debug;
  fn.call(log, "[Renderer]", ...args);
});

// Script management handlers
ipcMain.handle("get-scripts", async () => {
  return settings.scripts || [];
});

ipcMain.on("update-script-name", (event, { id, name }) => {
  const script = settings.scripts?.find((s) => s.id === id);
  if (script) {
    script.name = name.trim() || script.name;
    saveSettings(settings);
    const mainWindow = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("index.html"));
    const displayWindow = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("display.html"));
    mainWindow?.webContents.send("shared-window-channel", { type: "scripts-updated", payload: settings.scripts });
    updateScriptsSubmenu(settings.scripts, mainWindow, displayWindow, packageInfo, settings);
    const tray = getTray();
    if (tray) {
      createTrayMenu(mainWindow, displayWindow, packageInfo, null, settings, false);
    }
  }
});

ipcMain.on("update-script-steps", (event, { id, steps }) => {
  const script = settings.scripts?.find((s) => s.id === id);
  if (script) {
    script.steps = steps;
    saveSettings(settings);
    const mainWindow = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("index.html"));
    mainWindow?.webContents.send("shared-window-channel", { type: "scripts-updated", payload: settings.scripts });
  }
});

ipcMain.on("delete-script", (event, scriptId) => {
  if (settings.scripts) {
    settings.scripts = settings.scripts.filter((s) => s.id !== scriptId);
    saveSettings(settings);
    const mainWindow = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("index.html"));
    const displayWindow = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("display.html"));
    mainWindow?.webContents.send("shared-window-channel", { type: "scripts-updated", payload: settings.scripts });
    updateScriptsSubmenu(settings.scripts, mainWindow, displayWindow, packageInfo, settings);
    const tray = getTray();
    if (tray) {
      createTrayMenu(mainWindow, displayWindow, packageInfo, null, settings, false);
    }
  }
});

// Handler for opening folder containing file
ipcMain.handle("open-containing-folder", async (event, filePath) => {
  try {
    shell.showItemInFolder(filePath);
    return { success: true };
  } catch (error) {
    console.error("Error opening containing folder:", error);
    return { success: false, error: error.message };
  }
});
