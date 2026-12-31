// What the last attempt left on each target the uploader writes (#177). The roster catches up seconds
// after an update ends — and never, for a cockpit side waiting in its bootloader — so until a fresh
// row comes, a dialog opened again must not start from the row from before the attempt. One owner
// (CockpitSide) for every such target: the dialog's "from", its footer and the history read this.
// Each roster drops what its rows now say themselves (`rowsCame`), whether or not a dialog asks.
import type { UpdateLeft } from '@shared/update'
import type { RunResult } from './update-flow'

/** What is known of a target from its last attempt, in place of its row. */
export interface LeftBehind {
  /** When the attempt ended. */
  t: number
  left: UpdateLeft
  /** The version it reported as the attempt ended; absent: its version isn't known. */
  runs?: string
  /** Its bootloader holds it, with no app to run, or one it stopped starting. */
  boot?: 'needs-firmware' | 'wont-start'
}

/** One dialog's part of it: what the last attempt left, and where its own attempts report. */
export interface LeftMemory {
  /** As it stands now: a roster may drop it while the dialog is open. */
  readonly known: LeftBehind | undefined
  /** An attempt that may have written ended. */
  ended(r: RunResult, left: UpdateLeft): void
}

export class LeftBehinds {
  private readonly targets = new Map<number, LeftBehind>()

  constructor(private readonly now: () => number) {}

  /**
   * A roster came. `fresh`: the target's own row answers a request sent at `t` or later. True when
   * that dropped something.
   */
  rowsCame(fresh: (target: number, t: number) => boolean): boolean {
    const before = this.targets.size
    for (const [target, { t }] of this.targets) if (fresh(target, t)) this.targets.delete(target)
    return this.targets.size !== before
  }

  /** What the last attempt left on `target`, until its row says it. */
  of(target: number): LeftBehind | undefined {
    return this.targets.get(target)
  }

  memory(target: number): LeftMemory {
    const known = () => this.of(target)
    return {
      get known() {
        return known()
      },
      ended: (r, left) => this.ended(target, r, left)
    }
  }

  /** An attempt that may have written ended. One that wrote nothing changes nothing known. */
  private ended(target: number, r: RunResult, left: UpdateLeft): void {
    const runs = r.ok
      ? r.reports
      : r.failure.kind === 'wrong-version'
        ? r.failure.reported
        : undefined
    const wontStart = !r.ok && r.failure.kind === 'wont-start'
    this.targets.set(target, {
      t: this.now(),
      left,
      ...(runs && { runs }),
      ...(left === 'erased' && {
        boot: wontStart ? ('wont-start' as const) : ('needs-firmware' as const)
      })
    })
  }
}
