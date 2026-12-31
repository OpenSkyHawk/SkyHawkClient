// What *Install version…* offers a board or a Gateway side (#177), and why nothing can be installed
// now: one rule for the list shown (a board's Settings tab, the Gateway sheet) and for the pick main
// accepts (NodeHub.boardToUpdate, sideToInstall). The saved
// releases and their images are releases' (`installable()`), handed in; no file is read here.
//
// The version a board runs is left out: installing it again changes nothing. A board its bootloader
// holds runs none, so every version is listed, the one it last reported too — except, for one that
// won't start, the version this client itself installed there last (`crashed`, from update): its row
// can't name the version that keeps restarting, so without that knowledge nothing is left out.
import { GATEWAY_NODE_ID } from '@shared/firmware'
import type { FirmwareRow, InstallBlock, ManualInstall, NodeView } from '@shared/nodes'
import type { ImageOf, SavedReleases } from '@shared/releases'

/** What the rule reads besides the board or the side itself. */
export interface ManualInstallInputs {
  /** The link is up. */
  live: boolean
  /** The Gateway answers, its cockpit side doesn't. */
  cockpitSilent: boolean
  /** An update runs, or the Gateway flashes something no run here follows. */
  updating: boolean
  saved?: SavedReleases
  /** The version this client's last install left on it, which won't start. */
  crashed?: string
}

function blockedBy(v: NodeView, i: ManualInstallInputs): InstallBlock | undefined {
  const e = v.entry
  if (!i.live) return 'link'
  if (i.cockpitSilent) return 'cockpit-silent'
  if (e.notSeen || e.availability === 'offline') return 'offline'
  // Ahead of *not reported*: while the Gateway flashes, no row comes, and this is why.
  if (i.updating) return 'updating'
  // A board in its bootloader may not report a version; it can still be installed on.
  if (e.availability === 'unknown' || (!v.firmware.boot && !v.firmware.version)) {
    return 'not-reported'
  }
  return undefined
}

/** What is offered of the saved releases, `leftOut` aside, and what blocks it. */
function offer(
  of: ImageOf,
  leftOut: string | undefined,
  blockedNow: InstallBlock | undefined,
  s: SavedReleases | undefined
): ManualInstall {
  const saved = s?.versions ?? []
  const withImage = saved.filter((c) => !c.tooNew && s!.hasImage(c.version, of))
  // The USB side only: a version that would lose the Gateway is never offered.
  const usable = 'side' in of ? withImage.filter((c) => s!.usbSide.findable(c.version)) : withImage
  const lost = usable.length < withImage.length
  // One too new for this client is listed whatever it holds: it may not even be saved.
  const versions = usable.length
    ? [...usable, ...saved.filter((c) => c.tooNew)].filter((c) => c.version !== leftOut)
    : []
  const none = versions.every((c) => c.tooNew)
  const blocked =
    blockedNow ??
    (!withImage.length ? 'no-image' : !none ? undefined : lost ? 'none-findable' : 'only-installed')
  return {
    versions,
    ...(blocked && { blocked }),
    ...(lost && { lostUpTo: s!.usbSide.lostUpTo })
  }
}

/** Undefined for a board with no bootloader: only a programmer installs on it. */
export function manualInstall(v: NodeView, i: ManualInstallInputs): ManualInstall | undefined {
  const { boot, noBootloader, version } = v.firmware
  if (noBootloader) return undefined
  const installed = version && `${version.major}.${version.minor}.${version.patch}`
  const leftOut = boot ? (boot === 'wont-start' ? i.crashed : undefined) : (installed ?? undefined)
  return offer({ nodeId: v.entry.nodeId }, leftOut, blockedBy(v, i), i.saved)
}

/**
 * While the cockpit side doesn't respond, its own list waits too: *Retry the update* comes first
 * (the ticket's rule; the one place that decides it).
 */
const SILENT_BLOCKS_ITSELF = true

/**
 * A Gateway side's, from its Firmware sheet row. The USB side needs only the link: it is there to
 * answer while the cockpit side isn't. Undefined for a cockpit side with no bootloader.
 */
export function gatewayInstall(
  row: FirmwareRow,
  i: Omit<ManualInstallInputs, 'crashed'>
): ManualInstall | undefined {
  if (row.status === 'manual') return undefined
  const usb = row.side === 'usb'
  const silent = !usb && i.cockpitSilent
  const blocked: InstallBlock | undefined = !i.live
    ? 'link'
    : silent && SILENT_BLOCKS_ITSELF
      ? 'cockpit-silent'
      : i.updating
        ? 'updating'
        : !row.version && !silent
          ? 'not-reported'
          : undefined
  return offer(usb ? { side: 'usb' } : { nodeId: GATEWAY_NODE_ID }, row.version, blocked, i.saved)
}
