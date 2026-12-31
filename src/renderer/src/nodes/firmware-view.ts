// The Firmware button, sheet rows and Overview banner in words (#173), pure: main decides every
// row's status, the count and what can update (`cockpit:snapshot` firmware, overview.firmware);
// this only words them, as the design's `fwInfo` table draws them (CockpitMap.dc.html:837-850).
import { DASH, dayMonth } from '@shared/format'
import {
  FIRMWARE_CHIP,
  NO_BOOTLOADER,
  type BoardPanel,
  type FirmwareBanner,
  type FirmwareRow,
  type FirmwareSheet,
  type FirmwareStatus,
  type InstallBlock,
  type ManualInstall
} from '@shared/nodes'

/** One row as drawn: its dot, chip and the line beside the chip. */
export interface FirmwareRowView {
  key: string
  /** A board's name carries its NODE_ID; a Gateway side's doesn't. */
  name: string
  /** `node__dot` state class: on / off / warn / new, or none. */
  dot: string
  sym: string
  /** Absent with nothing saved to compare with: the row shows its version only. */
  chip?: string
  chipCls?: string
  sub: string
  /** What it opens: a board's panel by NODE_ID, or the Gateway sheet for either side (#177). */
  opens: number | 'gateway'
  /** Its button, as main offers it: the Gateway’s sides (#173, #187) or a board (#175). */
  update?: true
  /**
   * The button's words: *Retry* when the cockpit side doesn't respond (#187) or a bootloader holds
   * the board (#175), else *Update*.
   */
  button?: 'Update' | 'Retry'
  /** What it opens: the row's own update, or the USB side's first (#187). */
  action?: 'update' | 'retry' | 'usb-first'
}

/** Each status's dot and its symbol; its chip is shared (FIRMWARE_CHIP). */
const DOT: Record<Exclude<FirmwareStatus, 'no-release'>, [string, string]> = {
  updating: ['on', '↻'],
  paused: ['', ''],
  'not-responding': ['off', '✕'],
  'in-drive': ['warn', '!'],
  off: ['off', '✕'],
  'needs-firmware': ['off', '✕'],
  'wont-start': ['off', '✕'],
  'not-reported': ['', ''],
  manual: ['warn', '!'],
  mismatch: ['warn', '!'],
  custom: ['', ''],
  update: ['new', '↑'],
  newer: ['', ''],
  ok: ['on', '']
}

function chipView(status: Exclude<FirmwareStatus, 'no-release'>): {
  chip: string
  chipCls: string
} {
  const { text, tone } = FIRMWARE_CHIP[status]
  return { chip: text, chipCls: `vchip--${tone}` }
}

function sub(r: FirmwareRow, target: string | undefined): string {
  const v = r.version ?? ''
  // The cockpit side's target is the version its USB side carries, when it carries one (#187).
  const to = r.to ?? target
  switch (r.status) {
    case 'updating':
      if (r.nodeId === undefined) return `${r.version ?? 'not responding'} → ${to}`
      // A board (#175): a retry has no version to come from.
      return r.version ? `${r.version} → ${to}` : `→ ${to}`
    case 'paused':
      return 'Gateway cockpit side updating'
    case 'not-responding':
      return 'the Gateway answers; its cockpit side doesn’t'
    case 'in-drive':
      return 'waiting in its update drive'
    case 'off':
      return r.version ? `last reported ${v}` : 'no version reported'
    case 'needs-firmware':
      return 'the last update didn’t finish'
    case 'wont-start':
      return 'its firmware kept restarting'
    case 'not-reported':
      return r.notReported ? 'version not reported' : ''
    case 'manual':
      return `${v} · ${NO_BOOTLOADER}`
    case 'mismatch':
      return `${v} · the Gateway is on ${r.gatewayMajor}.x`
    case 'custom':
      if (r.nodeId === undefined) return `${v} · no image in ${target}`
      return r.kind === 'pdu'
        ? `${v} · no image for #${r.nodeId} in ${target}`
        : `${v} · panel groups install their own build`
    case 'update':
      if (r.action === 'usb-first') return `${v} → ${to} · update the USB side first`
      return r.bundled ? `${v} → ${to} · carried by the USB side` : `${v} → ${to}`
    case 'newer':
      return r.bundled ? `${v} · the USB side carries ${to}` : `${v} · the release is ${target}`
    case 'ok':
    case 'no-release':
      return v
  }
}

export function firmwareRowView(r: FirmwareRow, target: string | undefined): FirmwareRowView {
  const name = r.nodeId === undefined ? r.name : `${r.name} · #${r.nodeId}`
  const opens = {
    opens: r.nodeId ?? ('gateway' as const),
    ...(r.action && {
      update: true as const,
      button: r.action === 'retry' ? ('Retry' as const) : ('Update' as const),
      action: r.action
    })
  }
  if (r.status === 'no-release')
    return { key: r.key, name, dot: '', sym: '', sub: sub(r, target), ...opens }
  const [dot, sym] = DOT[r.status]
  return { key: r.key, name, dot, sym, ...chipView(r.status), sub: sub(r, target), ...opens }
}

/** A board's Status › Firmware section as drawn (CM:340-345): its chip, the boxes and the note. */
export interface BoardFirmwareView {
  installed: string
  /** Absent where the version line says it already (not reported, offline with none). */
  chip?: string
  chipCls?: string
  /** No bootloader, offline too: the warning box with *About the bootloader ↗*. */
  noBootloader: boolean
  /** Its update (#175), as its Firmware sheet row offers it. */
  button?: { label: string; action: NonNullable<FirmwareRow['action']> }
  note?: string
}

/** The note under a board's or a Gateway side's version (`fwDetail` note), by its sheet row. */
function versionNote(r: FirmwareRow): string | undefined {
  switch (r.status) {
    case 'off':
      return r.version ? 'Offline — it can be updated once it reports again.' : undefined
    case 'mismatch':
      return `Boards on a different major version than the Gateway don’t work together on the bus.${r.action ? ' Update it to match.' : ''}`
    case 'paused':
      return 'Paused while the Gateway’s cockpit side updates.'
    case 'not-responding':
      return 'The Gateway answers, but its cockpit side doesn’t report. Retry the update.'
    // With no image in the release, the chip alone (#177 adds From file…).
    case 'needs-firmware':
    case 'wont-start':
      return r.image
        ? 'Its bootloader is intact and waits for an image. Retry, or install another version.'
        : undefined
    default:
      return undefined
  }
}

/** The update button's words. The cockpit side goes to the version its USB side carries (#187). */
function updateLabel(r: FirmwareRow, target: string | undefined): string {
  if (r.action === 'retry') return 'Retry the update'
  if (r.action === 'usb-first') return 'Update the USB side first'
  return `Update to ${r.to ?? target}`
}

/** `target`: the release the sheet compares with, for the button. */
export function boardFirmwareView(fw: BoardPanel['firmware'], target?: string): BoardFirmwareView {
  const r = fw.row
  const chip =
    !r ||
    r.status === 'no-release' ||
    r.status === 'not-reported' ||
    (r.status === 'off' && !r.version)
      ? undefined
      : chipView(r.status)
  // The row's note first: a board its bootloader holds says why it reads 0.0.0 (main sends no hint).
  const note = (r && versionNote(r)) ?? fw.hint
  return {
    installed: fw.installed,
    ...chip,
    noBootloader: !!fw.noBootloader,
    ...(r?.action && {
      button: {
        label: updateLabel(r, target),
        action: r.action
      }
    }),
    ...(note && { note })
  }
}

/** Why nothing can be installed; `none-findable` is said by the line on what was left out. */
const BLOCKED: Record<Exclude<InstallBlock, 'none-findable'>, string> = {
  link: 'The Gateway isn’t connected — connect it first.',
  'cockpit-silent': 'The cockpit side doesn’t respond — retry the update first.',
  offline: 'Offline — you can install once it reports again.',
  'not-reported': 'It hasn’t reported its firmware version yet, so nothing can be installed.',
  updating: 'An update is running — wait for it to finish.',
  // #177 adds *From file…*, the way out for a board no release has an image for.
  'no-image': 'No saved firmware has an image for this board.',
  'only-installed': 'No other version is saved on this computer.'
}

/** A board's Settings › Firmware · manual install as drawn (#177). */
export interface ManualInstallView {
  options: { version: string; label: string; disabled: boolean }[]
  disabled: boolean
  /** Why it is disabled. */
  why?: string
  /** Which saved versions aren't listed, and why (the Gateway's USB side). */
  leftOut?: string
}

export function manualInstallView(m: ManualInstall): ManualInstallView {
  return {
    options: m.versions.map((c) => ({
      version: c.version,
      label: [
        c.version,
        ...(c.date !== undefined ? [dayMonth(c.date)] : []),
        ...(c.latest ? ['latest'] : []),
        ...(c.tooNew ? ['needs a newer client'] : [])
      ].join(' · '),
      disabled: !!c.tooNew
    })),
    disabled: !!m.blocked,
    ...(m.blocked && m.blocked !== 'none-findable' && { why: BLOCKED[m.blocked] }),
    ...(m.lostUpTo && {
      leftOut: `Firmware ${m.lostUpTo} and earlier isn’t listed: this client couldn’t find the Gateway afterwards.`
    })
  }
}

/** One side's section on the Gateway sheet (#177). */
export interface GatewaySideView extends Omit<BoardFirmwareView, 'noBootloader'> {
  /** Absent with no bootloader: only a programmer installs on it. */
  install?: ManualInstallView
}

export function gatewaySideView(
  r: FirmwareRow,
  install: ManualInstall | undefined,
  target: string | undefined
): GatewaySideView {
  const { noBootloader: _box, ...fw } = boardFirmwareView(
    { installed: r.version ?? (r.notReported ? 'version not reported' : DASH), row: r },
    target
  )
  const v = install && manualInstallView(install)
  return {
    ...fw,
    ...(r.status === 'manual' && {
      note: `${NO_BOOTLOADER.charAt(0).toUpperCase()}${NO_BOOTLOADER.slice(1)}.`
    }),
    ...(v && {
      install: {
        ...v,
        ...(install.blocked === 'no-image' && {
          why: 'No saved firmware has an image for this side.'
        })
      }
    })
  }
}

/** The Gateway sheet's dot: grey while nothing is known, red while its cockpit side is silent. */
export function gatewayDot(live: boolean, sheet: FirmwareSheet): string {
  if (!live) return ''
  return sheet.rows.some((r) => r.status === 'not-responding') ? 'off' : 'on'
}

const boards = (n: number) => `${n} board${n === 1 ? '' : 's'}`

/** Rows that turn the button's dot red (`fwStuck`): nothing runs there until it is fixed. */
const DOWN: ReadonlySet<FirmwareStatus> = new Set([
  'not-responding',
  'needs-firmware',
  'wont-start'
])

/** The plan toolbar's *Firmware · n* button: the count, its dot and its tooltip. */
export function firmwareButton(s: FirmwareSheet): { count: number; dot: string; title: string } {
  const n = s.attention
  const down = s.rows.some((r) => DOWN.has(r.status))
  if (!s.target)
    return {
      count: n,
      dot: down ? 'off' : n ? 'new' : '',
      title: 'No firmware release saved on this computer'
    }
  return {
    count: n,
    dot: down ? 'off' : n ? 'new' : s.allCurrent ? 'on' : '',
    title: n
      ? `${boards(n)} need${n === 1 ? 's' : ''} attention · latest release ${s.target}`
      : s.allCurrent
        ? `Every board runs ${s.target}`
        : `Nothing needs attention · latest release ${s.target}`
  }
}

/** The sheet's line when *Needs attention* lists nothing. */
export const firmwareNone = (s: FirmwareSheet): string =>
  s.allCurrent ? 'Every board runs the latest release.' : 'Nothing needs attention.'

/** The hint under the rows (CM:520). It says the release is saved only while one is. */
export const firmwareHint = (s: FirmwareSheet): string =>
  [
    'Versions as each board reports them.',
    ...(s.target ? ['The latest release is saved on this computer, so updates work offline.'] : []),
    'Panel groups run their own builds; boards without a bootloader need a programmer.'
  ].join(' ')

/** "a", "a and b", "a, b and c". */
function list(parts: string[]): string {
  return parts.length < 2
    ? (parts[0] ?? '')
    : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}

/** The Overview's firmware banner (OV:81): its bold head and the rest. */
export function firmwareBannerText(b: FirmwareBanner): { head: string; detail: string } {
  const can = [
    ...(b.gateway ? ['the Gateway'] : []),
    ...(b.pdus ? [`${b.pdus} PDU${b.pdus === 1 ? '' : 's'}`] : []),
    ...(b.boards ? [boards(b.boards)] : [])
  ]
  const manualVerb = b.manual === 1 ? 'needs' : 'need'
  const detail = can.length
    ? `${list(can)} can update.${b.manual ? ` ${b.manual} more ${b.manual === 1 ? 'board' : 'boards'} ${manualVerb} a manual update.` : ''}`
    : `${boards(b.manual)} ${manualVerb} a manual update.`
  return { head: `Firmware ${b.version} is out`, detail }
}
