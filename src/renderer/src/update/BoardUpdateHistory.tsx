import { historyText, historyTime, NO_HISTORY } from './history-view'
import { useUpdateStore } from './store'

/** A board's newest updates from this computer (#177), under its manual install in the Settings tab. */
export function BoardUpdateHistory({ board }: { board: number }) {
  const entries = useUpdateStore((s) => s.history.boards[board])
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
