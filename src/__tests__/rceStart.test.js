// Starting a shut-down Cloud Emulator device (public/stream-signaling.js) and how its state reads
// in the menus (public/stream-utils.js).
import { listRceDevices, rceDeviceStatus, rceStartOptions, startRceDevice } from "../../public/stream-signaling";
import { streamMenuLabel } from "../../public/stream-utils";

const API = "https://api.rce.roku.com/api/v1";
const source = { id: "rce-1", type: "rce", deviceId: 74, token: "pat" };

// A fake management API: `routes` maps "METHOD path" to a JSON body; requests are recorded.
function stubApi(routes) {
  const calls = [];
  vi.stubGlobal("fetch", async (url, opts = {}) => {
    const method = opts.method || "GET";
    const path = url.slice(API.length);
    calls.push({ method, path, body: opts.body ? JSON.parse(opts.body) : undefined, headers: opts.headers });
    const key = `${method} ${path}`;
    if (!(key in routes)) return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    const body = routes[key];
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  });
  return calls;
}

const device = (overrides = {}) => ({
  id: 74,
  name: "My TV",
  device_type: "tv",
  status: "shutdown",
  last_snapshot_id: 215,
  firmware_version_id: "305",
  ...overrides,
});

const firmwares = [
  { firmware_version_id: "300", device_type: "stb", display_name: "15.1 STB" },
  { firmware_version_id: "304", device_type: "tv", display_name: "15.2.4 TV" },
  { firmware_version_id: "305", device_type: "tv", display_name: "15.3 TV" },
];

// A start is remembered for a few minutes (the device reads "pending" meanwhile): each test runs
// an hour after the previous one so starts don't carry over.
let clock = Date.now();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime((clock += 60 * 60 * 1000));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const snapshots = [
  { id: 215, name: "base-snapshot", created_at: "2026-07-08T21:01:49Z", ready: true, base: true },
  { id: 217, name: "saving", created_at: "2026-07-10T10:00:00Z", ready: false },
  {
    id: 216,
    name: "Logged in",
    created_at: "2026-07-09T10:00:00Z",
    ready: true,
    firmware_version_display_name: "15.2.4 TV",
  },
];

test("start options list the firmware for the device's type and its ready snapshots, last used preselected", async () => {
  stubApi({
    "GET /devices?items=0": [device()],
    "GET /firmwareVersions": firmwares,
    "GET /devices/74/snapshots": snapshots,
  });
  const options = await rceStartOptions(source);
  expect(options).toEqual({
    name: "My TV",
    status: "shutdown",
    firmwares: [
      { id: "304", name: "15.2.4 TV" },
      { id: "305", name: "15.3 TV" },
    ],
    firmwareId: "305",
    snapshots: [
      { id: "216", name: "Logged in", createdAt: "2026-07-09T10:00:00Z", firmwareName: "15.2.4 TV", base: false },
      { id: "215", name: "base-snapshot", createdAt: "2026-07-08T21:01:49Z", firmwareName: "", base: true },
    ],
    snapshotId: "215",
  });
});

test("without a known last firmware or snapshot, the first firmware and newest snapshot are preselected", async () => {
  stubApi({
    "GET /devices?items=0": [device({ firmware_version_id: null, last_snapshot_id: null })],
    "GET /firmwareVersions": firmwares,
    "GET /devices/74/snapshots": snapshots,
  });
  const options = await rceStartOptions(source);
  expect(options.firmwareId).toBe("304");
  expect(options.snapshotId).toBe("216");
});

test("start options still load when the snapshots can't be listed", async () => {
  stubApi({ "GET /devices?items=0": [device()], "GET /firmwareVersions": firmwares });
  const options = await rceStartOptions(source);
  expect(options.snapshots).toEqual([]);
  expect(options.firmwareId).toBe("305");
});

test("starting from a chosen snapshot sends its id as a number", async () => {
  const calls = stubApi({
    "GET /devices?items=0": [device()],
    "POST /devices/74/start": device({ status: "pending" }),
  });
  await startRceDevice(source, { firmwareId: "304", snapshotId: "216" });
  expect(calls.find((c) => c.method === "POST").body).toEqual({
    snapshot_id: 216,
    firmware_version_id: "304",
    max_runtime: 3600,
  });
});

test("starting posts the chosen firmware, the last snapshot and the runtime", async () => {
  const calls = stubApi({
    "GET /devices?items=0": [device()],
    "POST /devices/74/start": device({ status: "pending" }),
  });
  expect(await startRceDevice(source, { firmwareId: "304", maxRuntime: 1800 })).toEqual({ status: "pending" });
  const start = calls.find((c) => c.method === "POST");
  expect(start.path).toBe("/devices/74/start");
  expect(start.body).toEqual({ snapshot_id: 215, firmware_version_id: "304", max_runtime: 1800 });
  expect(start.headers.Authorization).toBe("Bearer pat");
});

test("a device with no last snapshot starts from its newest ready one", async () => {
  const calls = stubApi({
    "GET /devices?items=0": [device({ last_snapshot_id: null })],
    "GET /devices/74/snapshots": snapshots,
    "POST /devices/74/start": device({ status: "shutdown" }),
  });
  // The start is queued even if the response still says shut down.
  expect(await startRceDevice(source, { firmwareId: "305" })).toEqual({ status: "pending" });
  expect(calls.find((c) => c.method === "POST").body).toEqual({
    snapshot_id: 216,
    firmware_version_id: "305",
    max_runtime: 3600,
  });
});

test("a device already running isn't started again", async () => {
  const calls = stubApi({ "GET /devices?items=0": [device({ status: "running" })] });
  expect(await startRceDevice(source, { firmwareId: "304" })).toEqual({ status: "running" });
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});

test("a rejected start reports the API's reason", async () => {
  vi.stubGlobal("fetch", async (url, opts = {}) =>
    opts.method === "POST"
      ? { ok: false, status: 400, json: async () => ({ detail: "max_runtime is too large" }) }
      : { ok: true, status: 200, text: async () => JSON.stringify([device()]) }
  );
  await expect(startRceDevice(source, { maxRuntime: 99999 })).rejects.toThrow(
    "Cloud Emulator API error (HTTP 400): max_runtime is too large"
  );
});

test("menus show a Cloud Emulator device's state", () => {
  const rce = { label: "My TV", streamType: "rce" };
  expect(streamMenuLabel({ ...rce, status: "running" })).toBe("My TV (RCE · Running)");
  expect(streamMenuLabel({ ...rce, status: "pending" })).toBe("My TV (RCE · Starting)");
  expect(streamMenuLabel({ ...rce, status: "shutdown" })).toBe("My TV (RCE · Shut down)");
  expect(streamMenuLabel(rce)).toBe("My TV (RCE)");
  expect(streamMenuLabel({ label: "Sim", streamType: "sim", status: "running" })).toBe("Sim (Simulator)");
});

test("start options still load when the firmware versions can't be listed", async () => {
  stubApi({ "GET /devices?items=0": [device()], "GET /devices/74/snapshots": snapshots });
  const options = await rceStartOptions(source);
  expect(options.firmwares).toEqual([]);
  expect(options.firmwareId).toBe("");
  expect(options.snapshotId).toBe("215");
});

test("a device with no last snapshot still starts when its snapshots can't be listed", async () => {
  const calls = stubApi({
    "GET /devices?items=0": [device({ last_snapshot_id: null })],
    "POST /devices/74/start": device({ status: "pending" }),
  });
  expect(await startRceDevice(source, { firmwareId: "304" })).toEqual({ status: "pending" });
  expect(calls.find((c) => c.method === "POST").body).toEqual({ firmware_version_id: "304", max_runtime: 3600 });
});

test("right after a start, a device the API still reports shut down reads as starting", async () => {
  const other = { ...source, id: "rce-2", deviceId: 75 };
  stubApi({
    "GET /devices?items=0": [device({ id: 75, last_snapshot_id: 215 })],
    "POST /devices/75/start": device({ id: 75, status: "shutdown" }),
  });
  await startRceDevice(other, { firmwareId: "304" });
  expect((await rceDeviceStatus(other)).status).toBe("pending");
  expect((await listRceDevices(other)).map((d) => d.status)).toEqual(["pending"]);
  // A second start in the meantime isn't sent.
  expect(await startRceDevice(other, { firmwareId: "304" })).toEqual({ status: "pending" });
});
