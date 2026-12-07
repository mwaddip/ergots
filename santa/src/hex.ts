/** Lower-case hex ⇄ bytes. Contract §4 requires lower-case hex everywhere. */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error(`odd-length hex: ${hex.length}`)
  if (!/^[0-9a-fA-F]*$/.test(hex)) throw new Error('bad hex: non-hex character')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return s // padStart on toString(16) is already lower-case
}
