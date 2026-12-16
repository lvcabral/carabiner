/*---------------------------------------------------------------------------------------------
 *  Carabiner - Simple Screen Capture and Remote Control App for Streaming Devices
 *
 *  Repository: https://github.com/lvcabral/carabiner
 *
 *  Copyright (c) 2024-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { useEffect, useState } from "react";
import Modal from "react-bootstrap/Modal";
import Button from "react-bootstrap/Button";
import Form from "react-bootstrap/Form";
import Spinner from "react-bootstrap/Spinner";
import { currentTheme } from "./ui";

const { electronAPI } = window;

// How long the device may run before the Cloud Emulator stops it (the account's limit may lower it).
const RUNTIME_OPTIONS = [
  { seconds: 15 * 60, label: "15 minutes" },
  { seconds: 30 * 60, label: "30 minutes" },
  { seconds: 60 * 60, label: "1 hour" },
  { seconds: 2 * 60 * 60, label: "2 hours" },
  { seconds: 4 * 60 * 60, label: "4 hours" },
  { seconds: 8 * 60 * 60, label: "8 hours" },
  { seconds: 16 * 60 * 60, label: "16 hours" },
  { seconds: 24 * 60 * 60, label: "24 hours" },
  { seconds: 48 * 60 * 60, label: "48 hours" },
];
const DEFAULT_RUNTIME = 60 * 60;

// "Before update (Jul 8, 2026, 9:01 PM) · 15.2.4 TV"; the device's first snapshot reads "(Original)".
function snapshotLabel(snapshot) {
  const date = snapshot.createdAt ? new Date(snapshot.createdAt) : null;
  const when =
    date && !Number.isNaN(date.getTime()) ? date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
  const detail = snapshot.base ? "Original" : when;
  return `${snapshot.name}${detail ? ` (${detail})` : ""}${snapshot.firmwareName ? ` · ${snapshot.firmwareName}` : ""}`;
}

// Offered when a shut-down Cloud Emulator device is picked (Video tab Active switch, or a menu):
// start it with a firmware version, then activate it. `request` is { deviceId, name } or null.
// `onStarted(request)` activates the source; a device found already running/starting skips the
// dialog and is activated right away.
function StartRceDialog({ request, onHide, onStarted }) {
  const [options, setOptions] = useState(null); // { name, status, firmwares, firmwareId, snapshots, snapshotId }
  const [firmwareId, setFirmwareId] = useState("");
  const [snapshotId, setSnapshotId] = useState("");
  const [maxRuntime, setMaxRuntime] = useState(DEFAULT_RUNTIME);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (!request) return undefined;
    let current = true;
    setOptions(null);
    setError("");
    setStarting(false);
    electronAPI
      .invoke("rce-start-options", request.deviceId)
      .catch((err) => ({ ok: false, message: err.message }))
      .then((res) => {
        if (!current) return;
        if (!res?.ok) {
          setError(res?.message || "Couldn't reach the Cloud Emulator.");
          return;
        }
        if (res.status === "running" || res.status === "pending") {
          // Started meanwhile (e.g. from the portal): nothing to ask.
          onStarted(request);
          onHide();
          return;
        }
        setOptions(res);
        setFirmwareId(res.firmwareId || "");
        setSnapshotId(res.snapshotId || "");
      });
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const name = options?.name || request?.name || "The device";

  const handleStart = async () => {
    setStarting(true);
    setError("");
    const res = await electronAPI
      .invoke("rce-start-device", { deviceId: request.deviceId, firmwareId, snapshotId, maxRuntime })
      .catch((err) => ({ ok: false, message: err.message }));
    setStarting(false);
    if (!res?.ok) {
      setError(res?.message || "The device didn't start.");
      return;
    }
    onStarted(request);
    onHide();
  };

  // Once Start is clicked it can't be taken back, so the dialog stays until the request is done.
  const handleHide = () => {
    if (!starting) onHide();
  };

  return (
    <Modal
      show={!!request}
      onHide={handleHide}
      centered
      size="sm"
      data-bs-theme={currentTheme()}
      aria-labelledby="start-rce-title"
    >
      <Modal.Header closeButton={!starting}>
        <Modal.Title id="start-rce-title" style={{ fontSize: "1rem" }}>
          Start {name}?
        </Modal.Title>
      </Modal.Header>
      <Modal.Body style={{ fontSize: "0.85rem" }}>
        <p>This Cloud Emulator device is shut down. Start it to watch and control it.</p>
        {!options && !error && (
          <div>
            <Spinner animation="border" size="sm" /> Loading firmware and snapshots…
          </div>
        )}
        {options && (
          <>
            <Form.Group controlId="start-rce-firmware" className="mb-2">
              <Form.Label>Firmware</Form.Label>
              {options.firmwares.length ? (
                <Form.Select size="sm" value={firmwareId} onChange={(e) => setFirmwareId(e.target.value)}>
                  {options.firmwares.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </Form.Select>
              ) : (
                <Form.Text as="div">No firmware versions listed; the Cloud Emulator picks one.</Form.Text>
              )}
            </Form.Group>
            {options.snapshots?.length > 1 && (
              // Only worth asking when snapshots were saved besides the one made with the device.
              <Form.Group controlId="start-rce-snapshot" className="mb-2">
                <Form.Label>Snapshot</Form.Label>
                <Form.Select size="sm" value={snapshotId} onChange={(e) => setSnapshotId(e.target.value)}>
                  {options.snapshots.map((snap) => (
                    <option key={snap.id} value={snap.id}>
                      {snapshotLabel(snap)}
                    </option>
                  ))}
                </Form.Select>
              </Form.Group>
            )}
            <Form.Group controlId="start-rce-runtime">
              <Form.Label>Stop after</Form.Label>
              <Form.Select size="sm" value={maxRuntime} onChange={(e) => setMaxRuntime(Number(e.target.value))}>
                {RUNTIME_OPTIONS.map((o) => (
                  <option key={o.seconds} value={o.seconds}>
                    {o.label}
                  </option>
                ))}
              </Form.Select>
            </Form.Group>
          </>
        )}
        {error && (
          <div className="text-danger mt-2" role="alert">
            {error}
          </div>
        )}
      </Modal.Body>
      <Modal.Footer>
        <Button size="sm" variant="secondary" onClick={handleHide} disabled={starting}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" autoFocus onClick={handleStart} disabled={!options || starting}>
          {starting ? (
            <>
              <Spinner animation="border" size="sm" /> Starting…
            </>
          ) : (
            "Start"
          )}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}

export default StartRceDialog;
