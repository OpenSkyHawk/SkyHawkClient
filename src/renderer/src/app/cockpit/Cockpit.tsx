import type { UpdateTargetRef } from '@shared/update'
import { useConfigStore } from '../../config'
import { CockpitTab } from '../../nodes'
import { BoardUpdateHistory, useUpdateStore } from '../../update'
import { ReleaseCard } from './ReleaseCard'

/** A Firmware row's update target: a Gateway side, or a board by NODE_ID. */
const targetOf = (row: string): UpdateTargetRef =>
  row === 'usb' || row === 'cockpit' ? { kind: row } : { kind: 'node', nodeId: Number(row) }

/**
 * The Cockpit tab (nodes), drawn against the PSU setting as main resolves it (config), with the
 * Firmware sheet's release card (releases), its rows' *Update* and each board's and Gateway side's
 * update history (update).
 */
export function Cockpit() {
  // The PSU setting as main resolves it (`config:changed`, R3.3).
  const psuView = useConfigStore((s) => s.psuView)
  const openUpdate = useUpdateStore((s) => s.openUpdate)
  return (
    <CockpitTab
      psuView={psuView}
      releaseCard={<ReleaseCard />}
      updateHistory={(row) => <BoardUpdateHistory row={row} />}
      // The Gateway's USB side (#173), its cockpit side (#187) and the boards by NODE_ID (#175). The cockpit side's *Update*
      // opens the USB side's first while that is behind the release: it carries the newer one.
      onUpdate={(row, action) => {
        openUpdate(action === 'usb-first' ? { kind: 'usb' } : targetOf(row))
      }}
      onInstall={(row, version) => openUpdate(targetOf(row), version)}
    />
  )
}
