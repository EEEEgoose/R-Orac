import { sha256 } from '@noble/hashes/sha256'

export function operationId() {
  const random = crypto.getRandomValues(new Uint8Array(16))
  return Date.now() + '-' + Buffer.from(random).toString('hex')
}

export function message(sessionId:string, fence:number, id:string, text:string) {
  // Fixed message schema: every object is in Orca's canonical key order.
  const body = { blocks:[{text,type:'text'}], kind:'message', role:'user' }
  const canonical = JSON.stringify({fields:{body},method:'agentSession.send',sessionId})
  const payloadFingerprint = Buffer.from(sha256(new TextEncoder().encode(canonical))).toString('hex')
  return {envelope:{sessionId,clientOperationId:id,expectedRuntimeFence:fence,payloadFingerprint},body}
}
