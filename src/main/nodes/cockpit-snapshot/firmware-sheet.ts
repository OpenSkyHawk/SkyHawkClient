// The Firmware button, sheet and Overview banner (#173): every board against the release, decided
// once here so the button's count, the sheet's *Needs attention* filter and the banner agree.
//
// The versions are what each side reports: the Gateway's USB side in HELLO_ACK (hid/calibration hands
// it to NodeHub), its cockpit side in its own `_NODE_STATUS` row, and every board in its row (v4,
// #171). The release is the newest one saved on this computer (releases' `target()`): its version
// order and its images are releases' rules, handed in with it.
//
// The chips are the design's `fwInfo` (CockpitMap.dc.html:817-858), in its order. The cockpit side
// (#187) is compared with the version its USB side carries (the bundle), else the release; it reads
// *updating* while its update runs, every board *paused*, and *not responding* when the Gateway
// answers but its cockpit side sends nothing. A board its bootloader holds (#175) reads *needs
// firmware* or *won't start*, from its row's BOOT_STATE (views' boardFirmware). A board reads
// *updating* while this client's update of it runs. While an update through the Gateway runs, no row
// offers a button.
import type { DeviceStatus, FirmwareVersion } from '@shared/gateway'
import type {
  FirmwareBanner,
  FirmwareRow,
  FirmwareSheet,
  FirmwareStatus,
  NodeView
} from '@shared/nodes'
import type { ReleaseTarget, SavedReleases } from '@shared/releases'
import { reportedVersion } from '../../gateway'

/** What the snapshot reads besides the node views and the link. */
export interface FirmwareInputs {
  /** The USB side's release from HELLO_ACK this connect; undefined until it answers. */
  usb?: FirmwareVersion
  /** The newest saved release; undefined while nothing is saved. */
  release?: ReleaseTarget
  /**
   * Update drives mounted while the link is down (update's drive watch, #173): the Gateway waiting
   * in its drive. 0 or absent: none.
   */
  usbDrives?: number
  /**
   * The cockpit side's uploader this connect (#187): whether the USB side has one, and the
   * cockpit-side version its firmware carries.
   */
  bridge?: { uploader: boolean; bundled?: string }
  /** An update of the cockpit side runs (#187): from and to. */
  cockpitUpdating?: { from?: string; to: string }
  /** An update of a board runs (#175): which, from and to. */
  boardUpdating?: { nodeId: number; from?: string; to: string }
  /** The Gateway flashes something no run here follows (#175): its USB side must not restart. */
  flashing?: true
  /** The cockpit side's last update left it with no app (#177): silent, whatever its row named. */
  cockpitErased?: true
  /** The saved releases a board can be set to by hand (#177). */
  saved?: SavedReleases
  /** The version each board won't start, by NODE_ID, where this client installed it last (#177). */
  crashed?: Readonly<Record<number, string>>
}

const text = (v: FirmwareVersion): string => `${v.major}.${v.minor}.${v.patch}`
const isZero = (v: FirmwareVersion) => v.major === 0 && v.minor === 0 && v.patch === 0

/** The statuses counted in *Needs attention* (the design's `need`). */
const ATTENTION: ReadonlySet<FirmwareStatus> = new Set([
  'update',
  'mismatch',
  'manual',
  'needs-firmware',
  'wont-start',
  'in-drive',
  'not-responding'
])

/** A reported version against the release: no release, no image, or the version order. */
function againstRelease(
  version: string,
  release: ReleaseTarget | undefined,
  image: Parameters<ReleaseTarget['hasImage']>[0]
): FirmwareStatus {
  if (!release) return 'no-release'
  if (!release.hasImage(image)) return 'custom'
  const c = release.compare(version)
  return c < 0 ? 'update' : c > 0 ? 'newer' : 'ok'
}

const row = (r: Omit<FirmwareRow, 'attention'>): FirmwareRow => ({
  ...r,
  attention: ATTENTION.has(r.status)
})

/** The Gateway's USB side: its HELLO_ACK this connect. */
function usbRow(live: boolean, f: FirmwareInputs): FirmwareRow {
  const base = { key: 'usb', side: 'usb' as const, name: 'Gateway · USB side' }
  // No port, but an update drive is mounted: an interrupted copy, or BOOTSEL held. Update finishes
  // it when the release has the image.
  if (!live && f.usbDrives) {
    return row({
      ...base,
      status: 'in-drive',
      ...(f.release?.hasImage({ side: 'usb' }) && { action: 'update' as const })
    })
  }
  if (!live || !f.usb) return row({ ...base, status: 'not-reported' })
  if (isZero(f.usb)) return row({ ...base, status: 'not-reported', notReported: true })
  const version = text(f.usb)
  const status = againstRelease(version, f.release, { side: 'usb' })
  // Behind the saved release, which has its image: the USB side's own update (#173).
  return row({
    ...base,
    version,
    status,
    ...(status === 'update' && !f.flashing && { action: 'update' as const })
  })
}

/**
 * The Gateway's cockpit side (#187): its own status row, against the version its USB side carries
 * (the bundle), else the release. Its update runs: *updating*. The Gateway answers but it sends
 * nothing: *not responding*, with Retry. With the USB side behind the release, its *Update* is the
 * USB side's first: that firmware carries the newer cockpit side.
 */
function cockpitRow(live: boolean, device: DeviceStatus, f: FirmwareInputs): FirmwareRow {
  const base = { key: 'cockpit', side: 'cockpit' as const, name: 'Gateway · cockpit side' }
  const bundled = f.bridge?.bundled
  const up = f.cockpitUpdating
  if (live && up) {
    return row({ ...base, status: 'updating', ...(up.from && { version: up.from }), to: up.to })
  }
  const fw = device.gateway?.firmware
  if (live && isCockpitSilent(device, f)) {
    const to = bundled ?? f.release?.version
    return row({
      ...base,
      status: 'not-responding',
      ...(to && { to }),
      ...(bundled && { bundled: true as const }),
      ...(to && { action: 'retry' as const })
    })
  }
  if (!live || !fw) return row({ ...base, status: 'not-reported' })
  if (!fw.version) return row({ ...base, status: 'not-reported', notReported: true })
  const version = text(fw.version)
  if (fw.noBootloader) return row({ ...base, version, status: 'manual' })
  const usbBehind = isUsbBehind(f)
  // *usb-first* opens the USB side's update, which waits for a flash still running.
  const action = !usbBehind
    ? { action: 'update' as const }
    : f.flashing
      ? {}
      : { action: 'usb-first' as const }
  if (!bundled) {
    const status = againstRelease(version, f.release, { nodeId: 0 })
    return row({
      ...base,
      version,
      status,
      ...(f.release && { to: f.release.version }),
      ...(status === 'update' && action)
    })
  }
  // The bundle is the target; behind the release, the USB side updates first and brings a newer one.
  const c = compareText(version, bundled)
  const status: FirmwareStatus = usbBehind || c < 0 ? 'update' : c > 0 ? 'newer' : 'ok'
  return row({
    ...base,
    version,
    status,
    to: usbBehind ? f.release!.version : bundled,
    bundled: true,
    ...(status === 'update' && action)
  })
}

/**
 * The Gateway answers, its cockpit side doesn't: its silence was noticed, or its last update left it
 * with no app, which is known first (#177).
 */
export const isCockpitSilent = (device: DeviceStatus, f: FirmwareInputs): boolean =>
  !!device.gateway?.cockpitSide || !!f.cockpitErased

/** What the Gateway updates before any board (gatewayFirst). */
export type GatewayFirst = 'cockpit' | 'usb' | 'manual'

const isUsbBehind = (f: FirmwareInputs) =>
  !!f.release && !!f.usb && f.release.compare(text(f.usb)) < 0

/**
 * What the Gateway updates before any board (#175): the boards' updates go through its cockpit
 * side. Its USB side when that is behind too, since its newer firmware carries the cockpit side's;
 * `manual` when the cockpit side is behind with no bootloader. Undefined: current, or not known.
 *
 * `picked`: a version picked by hand (#177) doesn't need the Gateway on the latest release, so
 * boards can follow a Gateway that was rolled back: only its cockpit side behind its own USB side
 * counts, and never the USB side's update.
 */
export function gatewayFirst(
  live: boolean,
  device: DeviceStatus,
  f: FirmwareInputs,
  picked = false
): GatewayFirst | undefined {
  const fw = device.gateway?.firmware
  if (!live || !fw?.version || device.gateway?.cockpitSide) return undefined
  const version = text(fw.version)
  const bundled = f.bridge?.bundled
  if (picked) {
    // A USB side that carries no cockpit side (a dev build) leaves only the release to install
    // from: behind both, or nothing here could bring it level.
    const behindUsb = bundled
      ? compareText(version, bundled) < 0
      : !!f.usb &&
        compareText(version, text(f.usb)) < 0 &&
        againstRelease(version, f.release, { nodeId: 0 }) === 'update'
    if (!behindUsb) return undefined
    return fw.noBootloader ? 'manual' : 'cockpit'
  }
  const behind = bundled
    ? isUsbBehind(f) || compareText(version, bundled) < 0
    : againstRelease(version, f.release, { nodeId: 0 }) === 'update'
  if (!behind) return undefined
  if (isUsbBehind(f)) return 'usb'
  return fw.noBootloader ? 'manual' : 'cockpit'
}

/** `x.y.z` against `x.y.z`: negative when `a` is older. */
function compareText(a: string, b: string): number {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return 0
}

/** A board in your cockpit, from its status row. */
function boardRow(v: NodeView, live: boolean, f: FirmwareInputs): FirmwareRow {
  const e = v.entry
  const base = { key: String(e.nodeId), nodeId: e.nodeId, name: e.name, kind: e.kind }
  const reported = reportedVersion(e.status)
  const version = reported ? text(reported) : undefined
  // While the link is down nothing on the bus is known: not reported, not offline (as drawn).
  // While the cockpit side updates every board waits, its input paused (#187).
  if (live && f.cockpitUpdating) {
    return row({ ...base, status: 'paused', ...(version && { version }) })
  }
  // This client's update of it (#175), ahead of everything its row says meanwhile: it drops off the
  // bus as it restarts, and its bootloader reports for it.
  const up = f.boardUpdating?.nodeId === e.nodeId ? f.boardUpdating : undefined
  if (live && up) {
    return row({ ...base, status: 'updating', ...(up.from && { version: up.from }), to: up.to })
  }
  if (!live || e.availability === 'unknown') return row({ ...base, status: 'not-reported' })
  if (e.notSeen || e.availability === 'offline') {
    return row({ ...base, status: 'off', ...(version && { version }) })
  }
  const image = !!f.release?.hasImage({ nodeId: e.nodeId })
  // Before the version: a board in its bootloader may not report one.
  const trouble = v.firmware.boot
  if (trouble) {
    return row({
      ...base,
      status: trouble,
      ...(version && { version }),
      ...(image && { image: true as const, action: 'retry' as const })
    })
  }
  if (!version) {
    return row({
      ...base,
      status: 'not-reported',
      ...(v.firmware.notReported && { notReported: true })
    })
  }
  if (v.firmware.noBootloader) return row({ ...base, version, status: 'manual' })
  if (v.firmware.mismatch) {
    return row({
      ...base,
      version,
      status: 'mismatch',
      gatewayMajor: v.firmware.mismatch.gateway,
      // Not when it runs the release already: then the Gateway is the one behind.
      ...(image &&
        f.release!.compare(version) !== 0 && { image: true as const, action: 'update' as const })
    })
  }
  const status = againstRelease(version, f.release, { nodeId: e.nodeId })
  return row({
    ...base,
    version,
    status,
    ...(status === 'update' && { action: 'update' as const })
  })
}

/**
 * The sheet: the Gateway's USB side, its cockpit side, then the boards in your cockpit (not the
 * new ones on the bus) — those needing attention first, then by NODE_ID.
 */
export function firmwareSheet(
  views: NodeView[],
  live: boolean,
  device: DeviceStatus,
  f: FirmwareInputs
): FirmwareSheet {
  const boards = views
    .filter((v) => v.entry.source !== 'new')
    .map((v) => boardRow(v, live, f))
    .sort((a, b) => Number(b.attention) - Number(a.attention) || a.nodeId! - b.nodeId!)
  const all = [usbRow(live, f), cockpitRow(live, device, f), ...boards]
  // One update at a time: no row offers another while the Gateway is busy with one.
  const busy = live && (!!f.cockpitUpdating || !!f.boardUpdating)
  const rows = busy ? all.map(({ action: _action, ...r }) => r) : all
  return {
    ...(f.release && { target: f.release.version }),
    rows,
    attention: rows.filter((r) => r.attention).length,
    allCurrent: !!f.release && rows.every((r) => r.status === 'ok')
  }
}

/**
 * The Overview's banner (OV:81): what can update, by kind — the Gateway (either side), then PDUs,
 * then other boards with a release image — and the boards with no bootloader that are behind.
 * Custom firmware isn't counted. None while nothing is behind.
 */
export function firmwareBanner(
  sheet: FirmwareSheet,
  release: ReleaseTarget | undefined
): FirmwareBanner | null {
  if (!release) return null
  const updates = sheet.rows.filter((r) => r.status === 'update')
  const banner: FirmwareBanner = {
    version: release.version,
    gateway: updates.some((r) => r.side),
    pdus: updates.filter((r) => r.kind === 'pdu').length,
    boards: updates.filter((r) => r.nodeId !== undefined && r.kind !== 'pdu').length,
    manual: sheet.rows.filter((r) => r.status === 'manual' && release.compare(r.version!) < 0)
      .length
  }
  return banner.gateway || banner.pdus || banner.boards || banner.manual ? banner : null
}
