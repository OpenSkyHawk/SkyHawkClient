import { historyText, historyTime, NO_HISTORY } from './history-view'
import { useUpdateStore } from './store'

/**
 * A Firmware row's newest updates from this computer (#177), under its manual install: a board's by
 * NODE_ID in its Settings tab, or a Gateway side's (`usb`, `cockpit`) on the Gateway sheet.
 */
export function BoardUpdateHistory({ row }: { row: string }) {
  const entries = useUpdateStore((s) => s.history.boards[row])
  return (
    <>
      <div className="section-h" style={{ marginTop: 14 }}>
        History · this computer
      </div>
      {entries?.length ? (
        <ul className="evt evt--one" aria-label="Update history">
          {entries.map((e, n) => {
            const text = historyText(e)
            return (
              <li key={`${e.t}-${n}`}>
                <time>{historyTime(e.t)}</time>
                <span title={text}>{text}</span>
              </li>
            )
          })}
        </ul>
      ) : (
        <div className="hint">{NO_HISTORY}</div>
      )}
    </>
  )
}
