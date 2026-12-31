// What *Install version…* offers a board (#177), and why nothing can be installed now: one rule for
// the list its Settings tab shows and for the pick main accepts (NodeHub.boardToUpdate). The saved
// releases and their images are releases' (`installable()`), handed in; no file is read here.
//
// The version a board runs is left out: installing it again changes nothing. A board its bootloader
// holds runs none, so every version is listed, the one it last reported too — except, for one that
// won't start, the version this client itself installed there last (`crashed`, from update): its row
// can't name the version that keeps restarting, so without that knowledge nothing is left out.
import type { InstallBlock, ManualInstall, NodeView } from '@shared/nodes'
import type { SavedReleases } from '@shared/releases'

/** What the rule reads besides the board itself. */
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

/** Undefined for a board with no bootloader: only a programmer installs on it. */
export function manualInstall(v: NodeView, i: ManualInstallInputs): ManualInstall | undefined {
  const { boot, noBootloader, version } = v.firmware
  if (noBootloader) return undefined
  const installed = version && `${version.major}.${version.minor}.${version.patch}`
  const leftOut = boot ? (boot === 'wont-start' ? i.crashed : undefined) : installed
  const { versions: saved = [], hasImage } = i.saved ?? {}
  const withImage = saved.filter((c) => !c.tooNew && hasImage?.(c.version, v.entry.nodeId))
  // One too new for this client is listed whatever it holds: it may not even be saved.
  const versions = withImage.length
    ? [...withImage, ...saved.filter((c) => c.tooNew)].filter((c) => c.version !== leftOut)
    : []
  const blocked =
    blockedBy(v, i) ??
    (!withImage.length
      ? 'no-image'
      : versions.every((c) => c.tooNew)
        ? 'only-installed'
        : undefined)
  return { versions, ...(blocked && { blocked }) }
}
