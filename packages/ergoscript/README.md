# @ergots/ergoscript

Pure-TypeScript ErgoTree parser, serializer, evaluator, and sigma-protocol verifier. Runs in evergreen browsers and Node.js 20+ with no WASM and no `Buffer`. ESM only.

Part of [`ergots`](https://github.com/mwaddip/ergots), validated against the JVM `sigma-state` reference through [SANTA](https://github.com/mwaddip/santa).

## Install

```bash
npm install @ergots/ergoscript
```

## Quick start

### Parse, serialize, and convert addresses

```ts
import {
  parseTree,
  serializeTree,
  isUnparsedTree,
  isP2PK,
  p2pkPublicKey,
  addressFromErgoTree,
  ergoTreeFromAddress,
} from '@ergots/ergoscript';

// Parse on-wire ErgoTree bytes.
// Pass { checkType: true } to enforce box-script rules (root must be SigmaProp).
const tree = parseTree(treeBytes);

if (!isUnparsedTree(tree)) {
  console.log(tree.header.version, tree.constants.length, tree.body.tag);
}

// Re-serialize to canonical wire bytes.
const encoded = serializeTree(tree);

// Extract a P2PK public key (33-byte compressed secp256k1 point).
if (isP2PK(tree)) {
  const pk = p2pkPublicKey(tree);
}

// Convert between ErgoTree and base58 Ergo address.
const address = addressFromErgoTree(tree, 'mainnet');
const fromAddress = ergoTreeFromAddress(address);
```

### Evaluate and reduce scripts

```ts
import { evaluate, evaluateWith, reduceWith, makeContext } from '@ergots/ergoscript';

// Evaluate a closed tree with default context.
const value = evaluate(tree);

// Evaluate with explicit blockchain and transaction context.
const ctx = makeContext({
  height: 1_000_000,
  activatedScriptVersion: 3,
});
const evaluated = evaluateWith(tree, ctx);
console.log(evaluated.kind, ctx.jitCost);

// Run full spend reduction (Deserialize substitution, script typing, and SigmaProp check).
const prop = reduceWith(tree, ctx);
```

`evaluate` and `evaluateWith` return an `SValue` discriminated union keyed on `.kind` and record the raw JIT execution cost on `ctx.jitCost`.

`reduceWith` runs the full spend-reduction path (`Interpreter.fullReduction`): it substitutes `DeserializeContext` and `DeserializeRegister` nodes, charges their decode and tree-byte costs, wraps a `Boolean` root in `BoolToSigmaProp`, evaluates the body, and requires a `SigmaProp` result. `@ergots/transaction` validates box spends through it.

### Verify sigma-protocol proofs

```ts
import { verifySignature } from '@ergots/ergoscript';

const valid: boolean = verifySignature(sigmaBoolean, message, signature);
```

`verifySignature` verifies Schnorr and Diffie-Hellman sigma proofs across all six `SigmaBoolean` variants (`TrivialProp`, `ProveDlog`, `ProveDhTuple`, `Cand`, `Cor`, and `Cthreshold` with GF(2^192) threshold interpolation). Malformed proof bytes or invalid points throw `VerifyError`.

## Capabilities

- **Wire format:** Full ErgoTree, `SType`, `SValue`, `Expr`, and `SigmaBoolean` parsing and canonical serialization. Enforces the 4096-byte tree read window, activated script version checks, node construction checks, and size-bit soft-fork degradation.
- **Box tree helpers:** `boxTreeOf`, `reencodeTreeBytes`, `seedBoxTree`, `boxBytesOf`, `boxIdOf`, `isTypeWrittenAt`, and `serializeBoxAtTreeVersion`.
- **Evaluator:** Supports v5 and v6 (ErgoTree V3) scripts, including `SUnsignedBigInt`, first-class functions and lexical closures, 71 expression arms, a 148-entry method-call registry, authenticated AVL+ operations via `@ergots/avltree`, and JVM-accurate JIT cost accounting.
- **Soft-fork spend gate:** `activatedVersionOfBlock` and `checkSoftForkCondition` implement the JVM's version-activation checks for transaction validation.
- **Typed errors:** Structured error classes carrying string `.code` values across every wire codec (`ErgoTree`, `Expr`, `SType`, `SValue`, `SigmaBoolean`), `ExprTpeError`, `AddressDecodeError`, `EvalError` (92 codes), and `VerifyError` (9 codes).

## Out of scope

- **ErgoScript source compiler.** This package operates on binary ErgoTree bytes, not `.es` source text.
- **Sigma-protocol prover.** `verifySignature` checks proofs; generating spending proofs is out of scope.
- **Transaction construction and key management.** Wallet derivation, box selection, and signing belong in higher-level packages.

## Browser compatibility

Runs unchanged in evergreen browsers and Node.js >= 20. Pure and synchronous: no I/O, no clock, no PRNG, no `Buffer`, no `node:*` imports, and no WASM.

## Documentation

- [`API.md`](./API.md): Complete export list, signatures, type definitions, and error code tables.
- [`facts/ergoscript.md`](../../facts/ergoscript.md): Interface contract hub linking the wire, evaluator, and sigma-protocol specifications.

## License

MIT
