// The update history's words (#177), pure: main keeps the entries and picks what each view shows
// (`update:history`); this words them, in one format: `from → to · source · result [· now node n]`
// (CockpitMap.dc.html HIST, failUp). What the board ran before and why an attempt failed are the
// update dialog's own words (update-view.ts).
import { dayMonth, hhmm } from '@shared/format'
import type { UpdateHistory, UpdateHistoryEntry } from '@shared/update'
import { failView, fromText } from './update-view'

/** A board, or Settings, with no entry. */
export const NO_HISTORY = 'No updates from this computer yet.'

/** An attempt the client left running, so its result was never read. */
const NOT_SEEN = 'result not seen'

function resultText(e: UpdateHistoryEntry): string {
  const r = e.result
  if (r.kind === 'ok') return 'OK'
  if (r.kind === 'not-seen') return NOT_SEEN
  const { title } = failView(r.failure, e)
  // Refused before the erase: the board still runs what it ran.
  const still = r.after === 'refused' && e.from ? ` · still on ${e.from}` : ''
  return `failed (${title.toLowerCase()})${still}`
}

/** `1.0.0 → 1.0.1 · release 1.0.1 · OK`. */
export function historyText(e: UpdateHistoryEntry): string {
  const source = e.source.kind === 'file' ? `file ${e.source.name}` : `release ${e.source.version}`
  const moved = e.newNodeId === undefined ? '' : ` · now node ${e.newNodeId}`
  return `${fromText(e)} → ${e.to} · ${source} · ${resultText(e)}${moved}`
}

/** `29 Nov 20:35`. */
export const historyTime = (t: number): string => `${dayMonth(t)} ${hhmm(t)}`

/** Settings' *Update history* row: the count, and the newest entry. */
export function historyRow(h: UpdateHistory): { count: string; desc: string } {
  const count = String(h.count)
  if (!h.last) return { count, desc: NO_HISTORY }
  const { name, t } = h.last
  return {
    count,
    desc:
      `${count} update${h.count === 1 ? '' : 's'} from this computer · last: ${name} ` +
      `${historyText(h.last)}, ${historyTime(t)}. Each board’s history is in its Cockpit panel.`
  }
}
