// What says that a version found running on a target was put there by this update (#177). The
// version alone doesn't, where the target's row named it before too: a flash that never ran reads
// the same as one that did. One owner for every target the uploader writes: the boards and the
// Gateway's cockpit side.
import type { UplOutcome } from './uploader/upl-codec'

export class InstallProof {
  /** It ran another version than the one installed, before this dialog wrote anything. */
  ranOther = false
  /** It held no app as this attempt began. */
  noApp = false
  /** This attempt's image is known to have gone in: past the erase, or as its result says. */
  written = false

  /** An attempt begins. */
  begin(noApp: boolean): void {
    this.noApp = noApp
    this.written = false
  }

  /** Its flash ended, with this result of its own (none: lost, or another flash's). */
  ended(watch: { oldAppGone: boolean }, own?: UplOutcome): void {
    // Each of these comes only once the target has taken the whole image.
    const took =
      own?.result === 'OK' || own?.result === 'TIMEOUT' || own?.result === 'VERSION_MISMATCH'
    this.written = watch.oldAppGone || took
  }

  /** The version installed runs there now: this update put it there. */
  get installed(): boolean {
    return this.ranOther || this.noApp || this.written
  }
}
