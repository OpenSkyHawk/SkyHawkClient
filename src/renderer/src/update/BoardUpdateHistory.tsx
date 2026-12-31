import { historyText, historyTime, NO_HISTORY } from './history-view'
import { useUpdateStore } from './store'

/** A board's newest updates from this computer (#177), in its panel's Settings tab. */
export function BoardUpdateHistory({ board }: { board: number }) {
  const entries = useUpdateStore((s) => s.history.boards[board])
  return (
    <div className="sh__sec">
      <div className="section-h">History · this computer</div>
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
    </div>
  )
}
