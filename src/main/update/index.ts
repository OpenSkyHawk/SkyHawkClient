// update: the firmware update the client runs, one at a time, and the shared update dialog's state
// (#173). Exports only what app uses: the host, its ports and its intents.
export { UpdateHistoryLog, type HistoryFileIO } from './update-history'
export { UpdateHost, type UpdateHostDeps } from './update-host'
export { type UsbSidePorts, type UsbSideTiming } from './usb-side-update'
export { uf2Drive, type DriveFs, type Uf2Drive } from './uf2-drive'
export { registerUpdateIpc } from './ipc'
export { type UplFrame, type UplReply, type UploaderLink } from './uploader/uploader-client'
export { type CockpitSideDeps, type CockpitSideState } from './cockpit-side'
export { type BoardPorts, type BoardRowNow, type UpdatableBoard } from './board-update'
