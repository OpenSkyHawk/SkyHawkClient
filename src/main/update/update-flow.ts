// One update target's own part of the update dialog (#187): its name, steps, checks and run. The
// host (update-host.ts) owns what every update shares — the relay and link checks, *I understand*,
// one update at a time, the phase, Retry from where the failure says, Close — and asks the flow
// for the rest. The Gateway's USB side (#173), its cockpit side (#187) and the boards (#175)
// are flows.
import type {
  UpdateCalibration,
  UpdateCheck,
  UpdateFailure,
  UpdateLeft,
  UpdateNote,
  UpdateState,
  UpdateStepKey,
  UpdateTargetRef
} from '@shared/update'

/** Told as the run goes: a step starts, its progress, the line above the steps. */
export interface StepReport {
  step(index: number): void
  pct(n: number): void
  /** The run's note (#187); undefined clears it. */
  note?(note: UpdateNote | undefined): void
}

export type RunResult =
  | { ok: true; reports: string; calibration?: UpdateCalibration }
  | {
      ok: false
      failure: UpdateFailure
      at: number
      retryFrom: number
      /** What it left on the board (#187); set by a flow whose target the uploader writes. */
      after?: UpdateLeft
    }

/** What a flow adds to the dialog beyond the host's own fields. */
export type FlowView = Pick<
  UpdateState,
  | 'boardKind'
  | 'status'
  | 'manual'
  | 'from'
  | 'fromState'
  | 'inDrive'
  | 'bundle'
  | 'sizeKb'
  | 'halves'
  | 'majors'
>

export interface UpdateFlow {
  readonly target: UpdateTargetRef
  /** The board's name as the Firmware sheet shows it. */
  readonly name: string
  /** The version it is updated to. */
  readonly to: string
  /** The rough time the update takes, in seconds. */
  readonly estimateSec: number
  /** The run's steps, in order; may change once the run knows more (an image to stage). */
  steps(): readonly UpdateStepKey[]
  /** The first step the dialog lists: the steps before it are skipped (USB side, from its drive). */
  first(): number
  /** The target's own confirm checks, after the host's relay check. */
  checks(): UpdateCheck[]
  view(): FlowView
  /** Read what the confirm step shows before the run (a saved image's identity); then pushed. */
  prepare?(): Promise<void>
  /** Run from step `from`; resolves with the result or the failure and where Retry may restart. */
  run(from: number, report: StepReport): Promise<RunResult>
  /**
   * The run waits for a board it lost contact with (#187): Close may leave it to finish on its own
   * (`detach`).
   */
  detachable?(): boolean
  /** True when what it leaves running is its own flash, not one it waited for (#177). */
  detach?(): boolean
  /** The dialog closed in `phase` (never while it runs): give back what the run held. */
  close(phase: Exclude<UpdateState['phase'], 'run'>): void
}
