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
  /** An attempt to install `to` that may have written ended; `written`: it is known to have. */
  ended(r: RunResult, left: UpdateLeft, to: string, written: boolean): void
}

export class LeftBehinds {
  private readonly targets = new Map<number, LeftBehind>()
  /**
   * The version each target won't start, where this client's own last install there ended so (#177),
   * and when. Its row stays in that state and can't name the version, so fresh rows don't drop it:
   * only an app running there again, or another install known to have written, does.
   */
  private readonly crashes = new Map<number, { t: number; version: string }>()

  constructor(private readonly now: () => number) {}

  /**
   * A roster came. `fresh`: the target's own row answers a request sent at `t` or later. True when
   * that dropped something. `runs`: that row says an app runs on it.
   */
  rowsCame(
    fresh: (target: number, t: number) => boolean,
    runs: (target: number) => boolean
  ): boolean {
    const before = this.targets.size + this.crashes.size
    for (const [target, { t }] of this.targets) if (fresh(target, t)) this.targets.delete(target)
    for (const [target, { t }] of this.crashes) {
      if (fresh(target, t) && runs(target)) this.crashes.delete(target)
    }
    return this.targets.size + this.crashes.size !== before
  }

  /** The versions that won't start, by target (`crashes`). */
  crashed(): Record<number, string> {
    return Object.fromEntries([...this.crashes].map(([target, c]) => [target, c.version]))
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
      ended: (r, left, to, written) => this.ended(target, r, left, to, written)
    }
  }

  /** An attempt that may have written ended. One that wrote nothing changes nothing known. */
  private ended(
    target: number,
    r: RunResult,
    left: UpdateLeft,
    to: string,
    written: boolean
  ): void {
    const runs = r.ok
      ? r.reports
      : r.failure.kind === 'wrong-version'
        ? r.failure.reported
        : undefined
    const wontStart = !r.ok && r.failure.kind === 'wont-start'
    // Not known to have written: what won't start there may still be what did before.
    if (written) this.crashes.delete(target)
    if (written && wontStart) this.crashes.set(target, { t: this.now(), version: to })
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
