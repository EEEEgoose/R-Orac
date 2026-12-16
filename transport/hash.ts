import { createHash, createHmac } from 'node:crypto'

export function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest())
}

export function hkdf(_hash: unknown, ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  const prk = new Uint8Array(createHmac('sha256', salt).update(ikm).digest())
  const out = new Uint8Array(length)
  let prev = new Uint8Array(0)
  for (let offset = 0, counter = 1; offset < length; counter++) {
    const block = new Uint8Array(createHmac('sha256', prk).update(prev).update(info).update(new Uint8Array([counter])).digest())
    const take = Math.min(block.length, length - offset)
    out.set(block.subarray(0, take), offset)
    offset += take
    prev = block
  }
  return out
}
