// The host→bridge export addresses NodeStatus.h defines, parsed for scripts/sync-a4ec.ts. A file of
// its own so a test can import it: importing the sync script runs the sync.

export interface NodeStatusAddresses {
  /** NODE_STATUS_REQ_ADDR: "send the whole roster". */
  reqAddress: number
  /** NODE_FORGET_REQ_ADDR: "forget this node" (OpenSkyhawk#384). */
  forgetAddress: number
}

/** Throws, naming the define, when either is missing: the sync must never emit a guess. */
export function nodeStatusAddresses(header: string): NodeStatusAddresses {
  const address = (define: string): number => {
    const m = new RegExp(`#define\\s+${define}\\s+(0x[0-9A-Fa-f]+)`).exec(header)
    if (!m) throw new Error(`[sync] node-status contract missing in NodeStatus.h: ${define}`)
    return Number(m[1])
  }
  return {
    reqAddress: address('NODE_STATUS_REQ_ADDR'),
    forgetAddress: address('NODE_FORGET_REQ_ADDR')
  }
}
