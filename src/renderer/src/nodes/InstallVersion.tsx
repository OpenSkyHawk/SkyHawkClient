import type { ManualInstallView } from './firmware-view'

/**
 * *Install version…* (#177), for a board's Settings tab and each side on the Gateway sheet: the saved
 * versions, and why none can be installed now. A pick opens the update dialog at once, so the list
 * always shows *Install version…*.
 */
export function InstallVersion(props: {
  label: string
  view: ManualInstallView
  onInstall: (version: string) => void
}) {
  const v = props.view
  return (
    <>
      <div className="fw__alt" style={{ marginTop: 8 }}>
        <select
          className="input"
          aria-label={props.label}
          value=""
          disabled={v.disabled}
          onChange={(ev) => ev.target.value && props.onInstall(ev.target.value)}
        >
          <option value="">Install version…</option>
          {v.options.map((o) => (
            <option key={o.version} value={o.version} disabled={o.disabled}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      {v.why && <div className="hint">{v.why}</div>}
      {v.leftOut && <div className="hint">{v.leftOut}</div>}
    </>
  )
}
