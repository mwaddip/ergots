import type { SigmaBoolean } from '../mir/types'
import { VerifyError } from './errors'

/**
 * Ahead-of-time sigma-protocol *verification* cost of a reduced SigmaBoolean,
 * in JitCost units. Pure structural walk (no crypto performed). The tx cost
 * model scales each input's value to block cost via floor(·/10).
 *
 * Constants from the JVM sigmastate-interpreter (canonical for v6):
 *   Interpreter.scala:554-591 (estimateCryptoVerifyCost),
 *   SigSerializer.scala (ParseChallenge 10, ParsePolynomial base/perChunk 10,
 *     EvaluatePolynomial base/perChunk 3, chunkSize 1),
 *   Interpreter.scala:522-527 (ComputeCommitments_Schnorr 3400 / _DHT 6450),
 *   UnprovenTree.scala:210-221 (ToBytes_Schnorr 570 / _DHT 680 /
 *     ToBytes_ProofTreeConjecture 15).
 */
const PROVE_DLOG = 10 + 3400 + 570        // 3980
const PROVE_DHT = 10 + 6450 + 680         // 7140
const TO_BYTES_CONJECTURE = 15            // Cand / Cor / Cthreshold node cost

export function estimateCryptoCost(sb: SigmaBoolean): number {
  let total = 0
  const stack: SigmaBoolean[] = [sb]
  while (stack.length > 0) {
    const cur = stack.pop()!
    switch (cur.tag) {
      case 'TrivialProp':
        break
      case 'ProveDlog':
        total += PROVE_DLOG
        break
      case 'ProveDhTuple':
        total += PROVE_DHT
        break
      case 'Cand':
      case 'Cor':
        total += TO_BYTES_CONJECTURE
        for (let i = cur.items.length - 1; i >= 0; i--) stack.push(cur.items[i]!)
        break
      case 'Cthreshold': {
        const n = cur.items.length
        const k = cur.k
        if (!Number.isInteger(k) || k < 0 || k > n || n > 0xff) {
          throw new VerifyError(
            `estimateCryptoCost: invalid Cthreshold k=${k}, n=${n}`,
            'invalid-sigma-tree',
          )
        }
        const nCoefs = n - k
        const parsePoly = 10 + 10 * nCoefs          // ParsePolynomial PerItemCost(base 10, perChunk 10, chunk 1)
        const evalPoly = (3 + 3 * nCoefs) * n        // EvaluatePolynomial PerItemCost(base 3, perChunk 3, chunk 1) * nChildren
        total += parsePoly + evalPoly + TO_BYTES_CONJECTURE
        for (let i = n - 1; i >= 0; i--) stack.push(cur.items[i]!)
        break
      }
      default: {
        const _exhaust: never = cur
        throw new VerifyError(
          `estimateCryptoCost: unknown SigmaBoolean tag ${JSON.stringify(_exhaust)}`,
          'invalid-sigma-tree',
        )
      }
    }
  }
  return total
}
