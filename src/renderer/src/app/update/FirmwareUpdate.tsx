import { useNav } from '../kit'
import { useDcsStore } from '../../dcs'
import { useReleasesStore } from '../../releases'
import { UpdateDialog } from '../../update'

/**
 * The firmware update dialog (#173), over every tab while an update is open, with what other
 * topics do for it: *Stop relay* (dcs), *Check for updates* (releases) and *Install another
 * version…* (the board's Settings tab in the Cockpit, #177).
 */
export function FirmwareUpdate() {
  const toggleRelay = useDcsStore((s) => s.toggleRelay)
  const checkReleases = useReleasesStore((s) => s.checkReleases)
  const openInCockpit = useNav((s) => s.openInCockpit)
  const check = useReleasesStore((s) => s.releases.check.kind)
  return (
    <UpdateDialog
      onStopRelay={toggleRelay}
      onCheckReleases={checkReleases}
      onInstallAnother={(nodeId) => openInCockpit(nodeId, 'settings')}
      checkingReleases={check === 'checking' || check === 'downloading'}
    />
  )
}
