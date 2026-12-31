// The board this client updates now (#175), as the snapshot reads it while the run lasts. Its app
// stops and its bootloader answers for it: it sends no telemetry, its row says it is in its
// bootloader, and a slow restart drops it off the bus for a moment. None of that is a fault: we are
// doing it. So the model every section is built from says it is still there — once, here, so its
// tile, its group header, its panel, Attention, the Overview and Connected nodes agree. The Firmware
// sheet says *updating*. Only that board, and only until the run settles: one that stays gone then
// reads offline, as any board does.
import { NODE_BOOT_STATE } from '@shared/firmware'
import type { NodeModel, NodeModelEntry } from '@shared/nodes'
import { pduOutages } from '../power-zone'

export function whileUpdating(model: NodeModel, nodeId: number | undefined): NodeModel {
  if (nodeId === undefined || !model.nodes.some((e) => e.nodeId === nodeId)) return model
  const nodes = model.nodes.map((e) => (e.nodeId === nodeId ? present(e) : e))
  // A PDU that restarts isn't an outage; what it feeds is judged board by board meanwhile.
  return { ...model, nodes, outages: pduOutages(nodes) }
}

function present(e: NodeModelEntry): NodeModelEntry {
  const { offlineAt: _at, offlineVia: _via, notSeen: _notSeen, ...rest } = e
  return {
    ...rest,
    availability: 'online',
    ...(e.kind === 'pdu' && { readings: 'live' as const }),
    // Its bootloader's state is this update's, never *Needs firmware* (gateway's bootTrouble).
    ...(e.status && {
      status: { ...e.status, bootState: e.status.bootState | NODE_BOOT_STATE.UPDATING }
    })
  }
}
