import { useConfigStore } from '../../config'
import { CockpitTab } from '../../nodes'
import { BoardUpdateHistory, useUpdateStore } from '../../update'
import { ReleaseCard } from './ReleaseCard'

/**
 * The Cockpit tab (nodes), drawn against the PSU setting as main resolves it (config), with the
 * Firmware sheet's release card (releases), its rows' *Update* and each board's update history
 * (update).
 */
export function Cockpit() {
  // The PSU setting as main resolves it (`config:changed`, R3.3).
  const psuView = useConfigStore((s) => s.psuView)
  const openUpdate = useUpdateStore((s) => s.openUpdate)
  return (
    <CockpitTab
      psuView={psuView}
      releaseCard={<ReleaseCard />}
      updateHistory={(nodeId) => <BoardUpdateHistory board={nodeId} />}
      // The Gateway's USB side (#173), its cockpit side (#187) and the boards by NODE_ID (#175). The cockpit side's *Update*
      // opens the USB side's first while that is behind the release: it carries the newer one.
      onUpdate={(row, action) => {
        if (row === 'usb' || action === 'usb-first') openUpdate({ kind: 'usb' })
        else if (row === 'cockpit') openUpdate({ kind: 'cockpit' })
        else openUpdate({ kind: 'node', nodeId: Number(row) })
      }}
      onInstall={(nodeId, version) => openUpdate({ kind: 'node', nodeId }, version)}
    />
  )
}
