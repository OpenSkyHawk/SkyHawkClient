// Update topic contract (#173): the one firmware update the client runs at a time, and the shared
// update dialog that shows it. Imported by main, preload and the renderer.
//
// Main decides every state: the checks, each step, the failure and the result. The renderer only
// words them, by key. #173 brought the Gateway's USB side, #187 its cockpit side, #175 the boards.
//
// Versions travel as `x.y.z` text, never as a release tag.
import type { FirmwareStatus } from '../nodes/ipc'

/**
 * What an update is for: the Gateway's USB side (#173), its cockpit side, node 0 (#187), or a board
 * in your cockpit, by NODE_ID (#175).
 */
export type UpdateTargetRef =
  | { kind: 'usb' }
  | { kind: 'cockpit' }
  | { kind: 'node'; nodeId: number }

/** Where the dialog is: the confirm step, the run, a failure, or the result. */
export type UpdatePhase = 'confirm' | 'run' | 'fail' | 'done'

/** A confirm-step check: passed, or blocking the start until the user fixes it. */
export type UpdateCheck =
  /** The DCS relay is stopped (*Stop relay* when it isn't): updates need the sim idle. */
  | { kind: 'relay'; ok: boolean }
  /** The Gateway is connected. */
  | { kind: 'link'; ok: boolean }
  /**
   * The Gateway waits in its update drive with no port (an interrupted copy, or BOOTSEL held): it
   * takes the copy as it is. Not ok when it has left the drive (`none`: it is running again, or was
   * unplugged) or while more than one update drive is mounted (`many`: no guessing which board is
   * the Gateway).
   */
  | { kind: 'drive'; ok: boolean; problem?: 'none' | 'many' }
  /**
   * The target release is saved on this computer, with an image for this board. `bundle`: no image
   * is sent, the Gateway's own firmware carries it (the cockpit side, #187). `checking`: the saved
   * image is being read and checked against the board.
   */
  | { kind: 'image'; ok: boolean; version: string; bundle?: true; checking?: true }
  /**
   * The Gateway's USB side has the firmware uploader (it answers UPL_INFO): the cockpit side and
   * the boards.
   */
  | { kind: 'uploader'; ok: boolean }
  /**
   * A board (#175): the Gateway's cockpit side is current. `first`: what to update before the board
   * when it isn't — the cockpit side, or the USB side whose newer firmware carries it. `manual`: the
   * cockpit side has no bootloader, so only a programmer updates it.
   */
  | { kind: 'cockpit-side'; ok: boolean; first?: 'cockpit' | 'usb' | 'manual' }
  /**
   * The Gateway's USB side (#175): listed only while the Gateway still flashes a board or its cockpit
   * side with no run here (Close left it). A restart would cut that off.
   */
  | { kind: 'flashing'; ok: false }
  /** No calibration session is open on the Gateway: it refuses an update meanwhile. */
  | { kind: 'calibration'; ok: boolean }
  /** The image to send was built for this board (its identity block): a staged image only. */
  | { kind: 'built-for'; ok: boolean; nodeId: number }
  /** The image fits a board's flash limit; the board checks its own before anything is erased. */
  | { kind: 'fits'; ok: boolean; maxKb: number }

/**
 * One step of the run, by key. The Gateway's USB side: restart, copy, reconnect, confirm. A board
 * through the Gateway's uploader (#187): stage (only when an image is sent), enter its bootloader,
 * write, verify, restart, confirm.
 */
export type UpdateStepKey =
  | 'uf2'
  | 'copy'
  | 'rec'
  | 'stage'
  | 'boot'
  | 'write'
  | 'verify'
  | 'restart'
  | 'ver'

export interface UpdateStep {
  key: UpdateStepKey
  state: 'waiting' | 'on' | 'done' | 'bad'
  /** The copy's, staging's or writing's progress, 0–100, while it runs. */
  pct?: number
}

/**
 * A line the run shows above its steps (#187): the whole cockpit is paused; a write was
 * interrupted and is retried automatically (`n` of `of`); the retry went through; the client lost
 * contact and the Gateway carries on; contact is back; press the board's reset button (a Retry
 * after it didn't answer).
 */
export type UpdateNote =
  | { kind: 'paused' }
  | { kind: 'retrying'; n: number; of: number }
  | { kind: 'recovered' }
  | { kind: 'cut-off' }
  | { kind: 'back' }
  | { kind: 'press-reset' }

/** Why the board refused an image before writing it. */
export type UpdateRefusal = 'wrong-kind' | 'wrong-id' | 'too-big'

/** What a failure through the uploader left on the board (`UpdateState.after`). */
export type UpdateLeft = 'refused' | 'erased' | 'unknown'

/** Why the run stopped. Retry picks up where the failure says it safely can. */
export type UpdateFailure =
  /** The saved image couldn't be read; `message` is the release cache's own words (#192). */
  | { kind: 'image'; message: string }
  /** No update drive appeared after the restart (or there was no Gateway to restart). */
  | { kind: 'no-drive' }
  /** The copy to the update drive failed, or the drive went away during it. */
  | { kind: 'copy-failed' }
  /** With no Gateway port, more than one update drive is mounted: another RP2040 board's too. */
  | { kind: 'many-drives' }
  /** Started from the update drive, but the Gateway runs as a port again: nothing to copy to. */
  | { kind: 'left-drive' }
  /** The Gateway didn't come back, or didn't report its version, after the copy. */
  | { kind: 'no-reconnect' }
  /** It came back on another version than the target. */
  | { kind: 'wrong-version'; reported: string }
  // ── through the Gateway's uploader (#187) ──
  /** The board didn't answer the request to enter its bootloader: nothing was written. */
  | { kind: 'no-response' }
  /** The board has no bootloader: only a programmer updates it. */
  | { kind: 'no-bootloader' }
  /** The board refused the image, before or after its erase (`after`). */
  | { kind: 'refused'; why: UpdateRefusal }
  /** Writing or verifying failed after the automatic retries. */
  | { kind: 'write-failed' }
  /** It restarted but didn't report its new version in time. */
  | { kind: 'no-confirmation' }
  /** The Gateway lost power during the update, and the board doesn't answer now. */
  | { kind: 'not-responding' }
  /**
   * A board waits in its bootloader with no valid firmware (#175), read from its own row after the
   * update. `lost`: the Gateway lost power during it, and the result with it.
   */
  | { kind: 'needs-firmware'; lost?: true }
  /** A board's new firmware kept restarting, so its bootloader stopped starting it (#175). */
  | { kind: 'wont-start' }
  /** The Gateway lost power during the update, before anything was written. */
  | { kind: 'interrupted' }
  /** A calibration session is open on the Gateway: it refuses the update meanwhile. */
  | { kind: 'busy' }
  /** The Gateway's USB side has no uploader: it needs newer firmware first. */
  | { kind: 'no-uploader' }
  /** The Gateway didn't take the image, or didn't answer. */
  | { kind: 'no-answer' }
  /** A result this client doesn't know (a newer Gateway). */
  | { kind: 'unknown-result' }
/** What happened to the Gateway's axis calibration across the update (no prompt, ever). */
export type UpdateCalibration =
  /** It was cleared, and this computer's copy was written back. */
  | 'restored'
  /** It was cleared, and this computer has no saved copy. */
  | 'cleared-no-copy'
  /** It was cleared, and writing this computer's copy back failed. */
  | 'restore-failed'

/**
 * What the bus looks like after a board's update (#175) or the cockpit side's (#177), against the Gateway's major. Boards on
 * different majors don't work together (#171).
 */
export interface UpdateMajors {
  gateway: number
  /** This board's new major, when it isn't the Gateway's. */
  change?: number
  /** Other known boards already on another major, which stay there. */
  stays?: { name: string; version: string }[]
}

/** `update:state`: the update dialog, as main runs it. */
export interface UpdateState {
  target: UpdateTargetRef
  /** The board's name as the Firmware sheet shows it: `Gateway · USB side`. */
  name: string
  /** A board's kind (#175); absent for the Gateway's two sides. */
  boardKind?: 'pdu' | 'panel'
  /** The version it reports now; absent when it reports none. */
  from?: string
  /** A board's Firmware sheet status as the dialog opened (#177): the confirm step's chip. */
  status?: FirmwareStatus
  /**
   * The version was picked in *Install version…* (#177), not the Firmware sheet's: `to` may be any
   * saved release, and the update is no retry even where `fromState` is set.
   */
  manual?: true
  /**
   * The update is a retry, and the dialog shows the state in place of a version: the cockpit side
   * doesn't respond (#187), or a board its bootloader holds (#175: the row still carries the old
   * app's version).
   */
  fromState?: 'not-responding' | 'needs-firmware' | 'wont-start'
  /**
   * No image is sent: the Gateway's own firmware carries the cockpit side's (#187). Absent: the
   * image comes from a saved release.
   */
  bundle?: true
  /** The image's size in KB, when one is sent and known. */
  sizeKb?: number
  /**
   * It waits in its update drive (no port, no version): the update starts at the copy, and the
   * steps begin there.
   */
  inDrive?: true
  /** The version it is updated to. */
  to: string
  phase: UpdatePhase
  /** The confirm step's checks, in the order the dialog lists them. */
  checks: UpdateCheck[]
  /**
   * The Gateway's two sides would be on different majors after this update: the USB side's and
   * the cockpit side's. The start waits for *I understand* (`ack`).
   */
  halves?: { usb: number; cockpit: number }
  /**
   * A board (#175) or the cockpit side (#177): boards on another major than the Gateway's cockpit
   * side after this update. The
   * start waits for *I understand* (`ack`).
   */
  majors?: UpdateMajors
  ack: boolean
  /** Every check passes, and *I understand* is ticked when it's asked for. */
  canStart: boolean
  /** The rough time the update takes, in seconds (worded by `aboutSeconds`). */
  estimateSec: number
  steps: UpdateStep[]
  /** The whole update's progress, 0–100. */
  pct: number
  /** The run's line above its steps, while it runs (#187). */
  note?: UpdateNote
  /**
   * The run lost the Gateway and waits for it (#187): Close is offered, and leaves the Gateway to
   * finish on its own; the Firmware sheet shows what it runs once it is back.
   */
  closable?: true
  failure?: UpdateFailure
  /**
   * What a failure through the uploader left behind (#187): the board's old firmware (`refused`),
   * the board waiting in its bootloader (`erased`), or either (`unknown`: an earlier attempt in this
   * dialog ended without saying, #175). A Retry that writes nothing leaves what the attempt before
   * it left.
   */
  after?: UpdateLeft
  /** The result: the version it reports, and what happened to its calibration. */
  done?: {
    reports: string
    calibration?: UpdateCalibration
    /**
     * A version was picked for the USB side (#177), and the cockpit side now runs another than the
     * one it carries: *Install version…* there matches it.
     */
    cockpitDiffers?: true
  }
  /** The DCS relay is running (the confirm check, and the done step's hint when it isn't). */
  relayRunning: boolean
}

// ── the update history (#177) ───────────────────────────────────────────────

/** Where the image came from: a saved release, or the user's own file. */
export type UpdateSource = { kind: 'release'; version: string } | { kind: 'file'; name: string }

/** How an attempt ended. `not-seen`: the client left it running, so nobody read its result. */
export type UpdateHistoryResult =
  | { kind: 'ok' }
  /** `after`: what it left on the board, as the dialog's (`UpdateState.after`). */
  | { kind: 'failed'; failure: UpdateFailure; after?: UpdateLeft }
  | { kind: 'not-seen' }

/**
 * One attempt this computer ran, as it ended: a Retry is an entry of its own. `from`, `fromState`
 * and `inDrive` are the dialog's: what the board ran, or the state shown in place of a version.
 */
export interface UpdateHistoryEntry extends Pick<UpdateState, 'from' | 'fromState' | 'inDrive'> {
  /** When it ended. */
  t: number
  target: UpdateTargetRef
  /** The board's name then. */
  name: string
  to: string
  source: UpdateSource
  result: UpdateHistoryResult
  /** The NODE_ID the board moved to, when the update changed it. */
  newNodeId?: number
}

/** `update:history`: what the views show of the history. */
export interface UpdateHistory {
  /** Every entry kept. */
  count: number
  /** The newest one. */
  last?: UpdateHistoryEntry
  /**
   * Each board's newest entries, newest first, by `usb`, `cockpit` or NODE_ID. An update that
   * changed a board's NODE_ID is under both.
   */
  boards: Record<string, UpdateHistoryEntry[]>
}

export const UPDATE_HISTORY_EMPTY: UpdateHistory = { count: 0, boards: {} }

/** This topic's main -> renderer pushes; shared/app assembles them into `PushChannels`. */
export interface UpdatePushChannels {
  /** The update dialog after every change; null when no update is open. */
  'update:state': UpdateState | null
  /** The update history after each new entry (#177). */
  'update:history': UpdateHistory
}

/** Push channel names (main -> renderer). */
export const UPDATE_PUSH = {
  updateState: 'update:state',
  updateHistory: 'update:history'
} as const

/** Intent channel names (renderer -> main, invoke/response). */
export const UPDATE_CTRL = {
  /** The dialog as main holds it: a reloaded renderer's pull. */
  updateGet: 'update:get',
  /**
   * Open the dialog's confirm step for a target (refused while another update runs): at the release
   * the Firmware sheet compares with, or at a saved version picked by hand (#177).
   */
  updateOpen: 'update:open',
  /** Tick or untick *I understand*. */
  updateAck: 'update:ack',
  updateStart: 'update:start',
  /** Run again from where the failure said it safely can. */
  updateRetry: 'update:retry',
  /** Close the dialog (not while it runs). */
  updateClose: 'update:close',
  /** The update history: a reloaded renderer's pull. */
  updateHistoryGet: 'update:history-get'
} as const
