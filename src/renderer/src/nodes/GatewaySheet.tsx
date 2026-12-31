import type { ReactNode } from 'react'
import { GATEWAY_NODE_ID } from '@shared/firmware'
import type { CockpitSnapshot, FirmwareRow } from '@shared/nodes'
import { Sheet } from '../app/kit'
import { gatewayDot, gatewaySideView } from './firmware-view'
import { InstallVersion } from './InstallVersion'

/** The Gateway's two firmwares, by their Firmware sheet row keys. */
const SIDES = [
  {
    key: 'usb',
    title: 'USB side',
    hint: 'A .uf2 can’t be checked, so the USB side installs saved releases only.'
  },
  {
    key: 'cockpit',
    title: 'Cockpit side',
    hint: 'Its own image only: built for node 0, a Gateway cockpit side.'
  }
] as const

/**
 * The Gateway sheet (#177): what each of its two sides runs, its update, *Install version…* and its
 * update history. The Firmware sheet's Gateway rows open it. Main decides every version, button and
 * reason (`cockpit:snapshot` firmware, gatewayInstall); this only words them.
 */
export function GatewaySheet(props: {
  snap: Pick<CockpitSnapshot, 'live' | 'firmware' | 'gatewayInstall'>
  onUpdate: (row: string, action: NonNullable<FirmwareRow['action']>) => void
  onInstall: (row: string, version: string) => void
  history?: (row: string) => ReactNode
  /** *Device details*: the title bar's Device popover. */
  onDetails: () => void
  onClose: () => void
}) {
  const { live, firmware, gatewayInstall } = props.snap
  return (
    <Sheet
      label="Gateway firmware"
      heading="Gateway"
      onClose={props.onClose}
      top={
        <>
          <div className="sh__head">
            <span className={`node__dot ${gatewayDot(live, firmware)}`} aria-hidden="true" />
            <span className="sh__title">Gateway</span>
            <span className="zone__id">#{GATEWAY_NODE_ID}</span>
          </div>
          <div className="sh__sub">USB side and cockpit side — one board, two firmwares</div>
        </>
      }
    >
      {SIDES.map(({ key, title, hint }) => {
        const row = firmware.rows.find((r) => r.side === key)
        if (!row) return null
        const v = gatewaySideView(row, gatewayInstall[key], firmware.target)
        return (
          <section className="sh__sec" key={key} aria-label={title}>
            <div className="section-h">{title}</div>
            <div className="dev__row">
              <span className="dev__k">Installed</span>
              <span className="dev__v fw__ver">
                {v.installed}
                {v.chip && <span className={`vchip ${v.chipCls}`}>{v.chip}</span>}
              </span>
            </div>
            {v.button && (
              <button
                className="browse fw__main"
                style={{ marginTop: 12 }}
                onClick={() => props.onUpdate(key, v.button!.action)}
              >
                {v.button.label}
              </button>
            )}
            {v.note && <div className="hint sh__hint">{v.note}</div>}
            {v.install && (
              <>
                <InstallVersion
                  label={`Install version, ${title}`}
                  view={v.install}
                  onInstall={(version) => props.onInstall(key, version)}
                />
                <div className="hint">{hint}</div>
              </>
            )}
            {props.history?.(key)}
          </section>
        )
      })}
      <div className="sh__foot">
        <button className="toolbtn" onClick={props.onDetails}>
          Device details
        </button>
      </div>
    </Sheet>
  )
}
