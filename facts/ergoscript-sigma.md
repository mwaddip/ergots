# `@ergots/ergoscript` — Sigma-Protocol Verifier Contract

This file documents the **sigma-protocol verifier slice** of the `@ergots/ergoscript` boundary contract. It covers the public `verifySignature` entry point, the `SigmaBoolean` 6-variant discriminated union, the `VerifyError` taxonomy, and pointers to the internal helpers.

For cross-cutting guarantees see [`facts/ergoscript.md`](./ergoscript.md). For the evaluator surface (which produces `SValue.SigmaProp` values consumed by `verifySignature`) see [`facts/ergoscript-eval.md`](./ergoscript-eval.md). For the wire-format parser that produces `SigmaBoolean` from on-wire bytes see [`facts/ergoscript-wire.md`](./ergoscript-wire.md).

## Scope

The verifier handles the full `SigmaBoolean` surface: the `TrivialProp(true|false)` constants, the `ProveDlog` and `ProveDhTuple` Schnorr-style leaves, and the `Cand` / `Cor` / `Cthreshold` conjectures. Leaf verification runs on `@noble/curves@2.2.0` (secp256k1 point ops; version-locked with `@noble/hashes@2.2.0`); the `Cthreshold` polynomial reconstruction runs on a pure-TS GF(2^192) module that adds no further runtime dependency. All 6 variants parse and serialize through the wire codec round-trip byte-equal.

`verifySignature` is the public entry point. The `SValue.SigmaProp` values it consumes are produced by the eval-side `CreateProveDlog` (Fixed(10)) / `CreateProveDhTuple` (Fixed(20)) / `Atleast` / `SigmaAnd` / `SigmaOr` arms — see [`facts/ergoscript-eval.md`](./ergoscript-eval.md).

## Public surface

```ts
verifySignature(sigmaBoolean: SigmaBoolean, message: Uint8Array, signature: Uint8Array): boolean
estimateCryptoCost(sigmaBoolean: SigmaBoolean): number   // JitCost units
class VerifyError extends Error { code: string }
type SigmaBoolean = ... // see Types section
```

### `verifySignature(sigmaBoolean, message, signature)`

- **Precondition:** `sigmaBoolean` is a valid `SigmaBoolean` (typically the `.value` from an `SValue.kind: 'SigmaProp'`). `message` is any `Uint8Array` (the hash/message signed by the prover). `signature` is the serialized Schnorr proof bytes as produced by sigma-rust's prover (or an equivalent conformant prover).

- **Postcondition (success — full 6-variant surface):**
  - **`TrivialProp(true)`** → returns `true` (signature is ignored, per sigma-rust `verifier.rs:97`).
  - **`TrivialProp(false)`** → returns `false` (signature is ignored).
  - **`ProveDlog`** or **`ProveDhTuple`** → returns `true` if and only if the Schnorr-style proof in `signature` is valid for `sigmaBoolean` and `message`. Returns `false` for a syntactically valid but cryptographically incorrect proof. (A proof is syntactically valid if it contains a 24-byte challenge plus the correct number of z scalars for the leaf type. **Scalar reads are lenient:** `ProofBytesReader.readScalarBytes` reads UP TO 32 bytes and left-pads with zeros when fewer remain — mirrors sigma-rust `read_scalar` at `sig_serializer.rs:250-255`. Prover-side leading-zero stripping is on-wire; surfaced first at mainnet h=220541 with a 55-byte P2PK signature.)
  - **`Cand`** → verifies recursively; all children inherit the parent 24-byte challenge (per `sig_serializer.rs:174-186` — no per-child challenges in proof bytes for Cand); returns `true` iff all children verify.
  - **`Cor`** → reads explicit 24-byte challenges for first (n-1) children from proof bytes; derives last child's challenge via XOR(parent, read challenges) (per `sig_serializer.rs:187-214`); returns `true` iff all children verify.
  - **`Cthreshold`** -> reads up to `(n-k)*24` polynomial coefficient bytes (no length prefix; count derived from tree structure) via `ProofBytesReader.readBytesUpTo`, matching JVM `SigSerializer.readBytesChecked` (`SigSerializer.scala:156-163,247-253`, `CoreByteReader.scala:94-98`, sigma-state 6.0.7); reconstructs `Gf2_192Poly` with `deg = Math.floor(read.length / 24)` (ignoring any trailing partial 24-byte coefficient while keeping the cursor at the end of the consumed slice, `GF2_192_Poly.scala:50-58`) and constant = parent challenge as `Gf2_192Element`; each child i (0-based array index) gets challenge = `polynomial.evaluate(i+1).toBytes()` (1-based eval point); returns `true` iff all children verify.

- **Postcondition (failure):** Throws `VerifyError` in these cases (see VerifyError taxonomy section for full details):
  - Thrown by the current verifier: `'empty-signature'`, `'truncated-signature'`, `'cthreshold-polynomial-bytes-mismatch'`, `'invalid-sigma-tree'`.
  - Other declared codes (`'conjecture-not-implemented'`, `'point-not-on-curve'`, `'scalar-out-of-range'`, `'cor-derived-challenge-mismatch'`, `'cthreshold-derived-challenge-mismatch'`) are reserved but currently unreachable; see taxonomy section.
  - A leaf point that fails secp256k1 decompression, in a hand-built `SigmaBoolean`, throws `@noble/curves`' plain `Error` from `decodePoint` (`crypto/secp256k1.ts:89`), not a `VerifyError`. A parsed `SigmaBoolean` cannot carry one: the wire parse validates each leaf point (`SigmaBooleanParseError('ec-point-invalid')`).

- **No tree-version gating.** The verifier does not read `treeVersion`; sigma-protocol verification is tree-version-independent.

- **Trailing bytes accepted.** Extra bytes after the last parsed scalar are silently ignored (mirrors sigma-rust's `proof_append_some_byte` proptest at `verifier.rs:229-235`).

- **Not a cost-charging operation.** `verifySignature` is a separate public function from `evaluate`; it does not interact with `EvalContext` or `jitCost`. Callers who want both a cost and signature verification compose `reduceWith` (a spend's cost) or `evaluateWith` (the evaluator's cost) with `verifySignature` manually.

### `estimateCryptoCost(sigmaBoolean)`

```ts
estimateCryptoCost(sigmaBoolean: SigmaBoolean): number   // JitCost units
```

Estimates the ahead-of-time sigma-protocol *verification* cost of a reduced `SigmaBoolean`, in **JitCost units** (the tx cost model scales to block cost via `floor(·/10)`). Pure structural walk; no crypto is performed. The cost-companion of `verifySignature` (it costs what `verifySignature` will verify).

Constants are taken from the JVM `Interpreter.estimateCryptoVerifyCost` (`sigmastate-interpreter Interpreter.scala:554-591`, canonical for v6):

| variant | cost (JIT) |
|---|---|
| `TrivialProp` | 0 |
| `ProveDlog` | 3980 (`ParseChallenge` 10 + `ComputeCommitments_Schnorr` 3400 + `ToBytes_Schnorr` 570) |
| `ProveDhTuple` | 7140 (10 + `ComputeCommitments_DHT` 6450 + `ToBytes_DHT` 680) |
| `Cand` / `Cor` | `15 + Σ children` (`ToBytes_ProofTreeConjecture` 15) |
| `Cthreshold(n, k)` | `(10 + 10·nCoefs) + (3 + 3·nCoefs)·n + 15 + Σ children`, `nCoefs = n − k` |

**Divergence note:** the vendored sigma-rust `crypto_cost.rs` omits the `+15` (`ToBytes_ProofTreeConjecture`) for `Cthreshold` — its own test asserts 11978 for 2-of-3-dlog where the JVM (and ergots) give 11993. ergots follows the JVM. Consumed by `@ergots/transaction`'s `validateStateful` block-cost model.

## SigmaProp-constant trivial-reduce (reduction cost)

Under `reduceWith()`, a tree without a Deserialize node whose root body is `Const(SSigmaProp, _)` or a `ConstPlaceholder` resolving to a `SigmaProp` takes `tryTrivialReduce(tree, ctx)` at a flat `ctx.addCost(50)` (5 block cost, `Eval_SigmaPropConstant.costKind.cost.toBlockCost`) before `validateSelfExtension`, matching JVM `Interpreter.fullReduction` (`Interpreter.scala:210-217`). Under `evaluate()` and `evaluateWith()` (`CErgoTreeEvaluator.eval`), evaluation dispatches directly to `evalConst` (5 JitCost, `values.scala:380`) or `evalConstPlaceholder` (1 JitCost, `values.scala:421`) after `validateSelfExtension`. (`verifySignature` itself charges no cost; see the note above.)

## Types

### `SigmaBoolean` (6-variant discriminated union)

```ts
type SigmaBoolean =
  | { tag: 'TrivialProp'; value: boolean }
  | { tag: 'ProveDlog'; h: Uint8Array }                // 33-byte SEC1 compressed
  | { tag: 'ProveDhTuple'; g: Uint8Array; h: Uint8Array; u: Uint8Array; v: Uint8Array }
  | { tag: 'Cand'; items: SigmaBoolean[] }
  | { tag: 'Cor'; items: SigmaBoolean[] }
  | { tag: 'Cthreshold'; k: number; items: SigmaBoolean[] }
```

`SigmaBoolean` is produced by:
1. The wire parser (`parseSigmaBoolean`) when decoding `SSigmaProp` constants — see [`facts/ergoscript-wire.md`](./ergoscript-wire.md).
2. The evaluator when `SValue.SigmaProp.value` is produced by `CreateProveDlog` / `CreateProveDhTuple` arms — see [`facts/ergoscript-eval.md`](./ergoscript-eval.md).

It is consumed by `verifySignature` (this slice) and by the eval-side `SigmaPropBytes` arm (which serializes back to bytes).

**Invariants** (held by `parseSigmaBoolean`):
- `ProveDlog.h.length === 33`
- `ProveDhTuple.{g,h,u,v}.length === 33`
- **GE canonical-bytes:** `ProveDlog.h` and `ProveDhTuple.{g,h,u,v}` are canonical SEC1 — exactly 33 zero bytes (identity) or a curve-validated `0x02`/`0x03`-lead compressed point. 0x00-lead wire payloads NORMALIZE to the canonical identity; invalid non-0x00-lead payloads throw `SigmaBooleanParseError('ec-point-invalid')`. Mirrors the JVM, which parses these leaves through `GroupElementSerializer.parse` (`SigmaBoolean.scala:36-44,71-80`). Eval-side producers already conform (`CreateProveDlog`/`CreateProveDhTuple` consume canonical `SValue.GroupElement` values — see the GE canonical-bytes invariant in [`facts/ergoscript-eval.md`](./ergoscript-eval.md)). The verifier and `SigmaPropBytes` may rely on canonicality; the identity-aware `ecPointEqual` stays as defense-in-depth.
- `Cand.items.length in [0, 0xFFFF]` (JVM `CAND` constructor has no `nonEmpty` require, `SigmaBoolean.scala:149`)
- `Cor.items.length in [0, 0xFFFF]` (JVM `COR` constructor has no `nonEmpty` require, `SigmaBoolean.scala:185`)
- `Cthreshold.items.length in [0, 255]` (JVM `CTHRESHOLD` `require`, `core/.../sigma/data/SigmaBoolean.scala:223`, checked after the children are read)
- `Cthreshold.k in [0, items.length]`

## `VerifyError` taxonomy (9 codes)

`VerifyError` is distinct from `EvalError`: it is thrown by `verifySignature` only, not by the recursive evaluator. The two surfaces don't interact — a caller composing `evaluateWith` or `reduceWith` with `verifySignature` may encounter both, but they carry separate `code` namespaces. Of the 9 declared codes, 4 are thrown by the current verifier and 5 are reserved — declared in `VerifyErrorCode` for ABI stability and future strict-check passes, never thrown today.

### Leaf and signature-read codes

- **`'empty-signature'`** — `signature.length === 0`. Sigma-rust returns `Ok(false)` for an empty proof via the `[] => false` match arm in `verify_signature` (`verifier.rs:99-100`); the TS port surfaces this as a typed throw so callers can distinguish "no proof provided" from "cryptographically incorrect proof". (Acknowledged divergence from sigma-rust; Decision #5 in the design spec.)

- **`'truncated-signature'`** - the signature ran out of bytes during a challenge read in the tree-walk (`ProofBytesReader.readChallenge` underrun at the root or a non-last `Cor` child, where the JVM always rejects via root-length mismatch or `Helpers.xorU` bounds failure), or a `TrivialProp` leaf appeared inside a conjecture. **Scalar reads and `Cthreshold` coefficient reads are lenient:** `ProofBytesReader.readScalarBytes` left-pads up to 32 available bytes with zeros, and `ProofBytesReader.readBytesUpTo` consumes up to `(n-k)*24` available bytes so `Gf2_192Poly` uses `Math.floor(read.length / 24)` whole coefficients (`SigSerializer.scala:156-163,247-253`, `GF2_192_Poly.scala:50-58`). Short coefficient or scalar reads therefore continue verification and return `true` or `false` by the Fiat-Shamir root challenge match, unless a later `Cor` child challenge read underruns (throws `'truncated-signature'`) or an empty / oversized (`> 100,000` children) conjecture returns `false`.

- **`'point-not-on-curve'`** — **reserved; not thrown** (listed as thrown until 2026-09-29). Declared for a leaf point that fails secp256k1 decompression, but the verifier calls `decodePoint` (`crypto/secp256k1.ts`) without wrapping it, so such a point in a hand-built `SigmaBoolean` throws `@noble/curves`' plain `Error` from `Point.fromBytes` (`:89`). A parsed `SigmaBoolean` cannot carry one: the wire parse validates each leaf point (`SigmaBooleanParseError('ec-point-invalid')`).

- **`'scalar-out-of-range'`** — **reserved; currently not thrown.** `scalarFromBytes` reduces mod n silently, mirroring sigma-rust's `Scalar::reduce_bytes` at `wscalar.rs:60-67`. The code is declared in `VerifyErrorCode` for a future slice that chooses to surface raw-bytes-≥-group-order-n as a typed throw per Decision #6 in the design spec.

### Conjecture-walk codes

- **`'conjecture-not-implemented'`** — **RESERVED; never thrown.** Was thrown when `verifySignature` encountered a `Cand`, `Cor`, or `Cthreshold` node before the conjecture walk existed. The verifier now handles the full conjecture surface; this code stays declared in `VerifyErrorCode` for ABI stability. Callers that catch this code keep compiling and running — they will simply never see it thrown.

- **`'cthreshold-polynomial-bytes-mismatch'`** — thrown on the defensive `k > n` check inside the Cthreshold verifier walk (internal guard); reserved for future strict structural-validation passes. Rarely reached in practice (`parseSigmaBoolean` already rejects `k > items.length` at parse time per `'cthreshold-k-out-of-range'` — see [`facts/ergoscript-wire.md`](./ergoscript-wire.md) `SigmaBooleanParseError` codes).

- **`'cor-derived-challenge-mismatch'`** — **reserved; not thrown.** Declared for a future pass that explicitly validates the XOR-derived last child's challenge recomputes against the Fiat-Shamir hash.

- **`'cthreshold-derived-challenge-mismatch'`** — **reserved; not thrown.** Declared for a future pass that explicitly validates polynomial-derived child challenges against the Fiat-Shamir hash at each leaf.

### Structural-validation code

- **`'invalid-sigma-tree'`** — thrown when `verifySignature` is invoked on a hand-constructed `Cthreshold` whose `k` is negative or not an integer (wire-parsed `Cthreshold` nodes always have integer `k >= 0`). Empty `Cand([])` and `Cthreshold(0, ...)` (including `Cthreshold(0, [])`) verify normally to match the JVM (`SigSerializer.scala:210-263`, `GF2_192_Poly.scala:50-57`), and empty `Cor([])` (top-level or nested) returns `false` without throwing, matching JVM `Interpreter.verifySignature` (`Interpreter.scala:462-484`). The wire parser still rejects `k > items.length` and `items.length > 255` at parse (`SigmaBoolean.scala:223`), and `verifySignature` throws `'cthreshold-polynomial-bytes-mismatch'` if a hand-built `Cthreshold` violates `k > items.length` or `items.length > 255`.

## Internal helpers (not part of the public contract)

The verifier composes from several internal modules. These are not part of the published API but useful for understanding the implementation:

- **`sigma/verifier.ts`** — the `verifySignature` core. Tree-walks `SigmaBoolean`, dispatches to leaf or conjecture verification per variant.
- **`sigma/fiat-shamir.ts`** - Fiat-Shamir challenge construction. Hashes the SigmaBoolean tree byte-encoding + message + commitment bytes to derive the root 24-byte challenge. Internal-node byte layout: `INTERNAL_NODE_PREFIX(0) | conj_type(0/1/2) | [k_byte if Cthreshold] | put_i16_be(n) | children...`, narrowing `children.length.toShort` (`n & 0xffff`) as in JVM `FiatShamirTree.toBytes` (`UnprovenTree.scala:279-280`, sigma-state 6.0.7), so wire-valid `Cand`/`Cor` counts in `32768..65535` wrap to signed 16-bit big-endian bytes.
- **`sigma/prop-bytes.ts`** — `SigmaBoolean → bytes` serialization. Factored from `fiat-shamir.ts` so both the `SigmaPropBytes` eval arm and the verifier path can share serialization logic without a circular dependency.
- **`sigma/sig-serializer.ts`** - `ProofBytesReader` with `readChallenge()` (24 bytes; throws `'truncated-signature'` on underrun), `readScalarBytes()` (up to 32 bytes, left-padded), `readBytesUpTo(n)` (up to `n` available bytes without throwing, used for `Cthreshold` coefficients per `SigSerializer.scala:156-163`), and `readBytes(n)` (strict `n`-byte read). Tracks the cursor position through the proof byte sequence as the verifier walks the tree.
- **`mir/sigma-boolean-normalize.ts`** — conjecture normalization helpers: `cthresholdReduce(k, items)` (direct port of `cthreshold.rs:34-84`), `candNormalized(items)` (direct port of `cand.rs:29-50`), `corNormalized(items)` (direct port of `cor.rs:29-50`).
- **`crypto/gf2_192.ts`** — GF(2^192) module for `Cthreshold` polynomial interpolation, pure-TS via `bigint`. `Gf2_192Element` class (add via XOR, multiply via 4-bit nibble table per `gf2_192.rs:82-153`, sqr, invert via Fermat z^(2^192 - 2), equals, isZero, isOne, fromBytes/toBytes) and `Gf2_192Poly` class (Newton-form incremental interpolation matching sigma-rust's `gf2_192poly.rs:71-115`; `interpolate`, `fromCoefficientsAndConstant`, `evaluate(x: number)` via Horner; `toBytes` serializes degree-1 through degree-N coefficients only, skipping the constant). Byte serialization is 24-byte LE-per-word. Irreducible polynomial x^192 + x^7 + x^2 + x + 1, with `IRRED_PENTANOMIAL = 0x87n`.
- **`crypto/secp256k1.ts`** — `@noble/curves` adapter for `ProveDlog` / `ProveDhTuple` Schnorr verification. Exposes `decodePoint(bytes: Uint8Array) → Point`, point arithmetic, and scalar operations. **DecodePoint divergence note (deliberate strict-reject):** our `decodePoint` requires all 33 bytes to be zero to recognize identity; sigma-rust's `ec_point.rs:139-151` dispatches on `buf[0] != 0` alone and would silently treat malformed `[0x00, non-zero...]` inputs as identity. Production-unreachable (sigma-rust's serializer always emits identity as exactly 33 zero bytes); strict-reject chosen as a safety margin against hostile inputs. See the central docstring at `packages/ergoscript/src/crypto/secp256k1.ts:decodePoint` for full rationale. Affects 9 invocations across 4 files (verifier.ts ×5, decode-point.ts, multiply-group.ts ×2, exponentiate.ts).

See `docs/specs/2026-05-16-ergoscript-phase-2g-medium-design.md` and `docs/specs/2026-05-17-ergoscript-phase-2g-combinators-design.md` for design rationale.

## Coverage

Full `SigmaBoolean` verifier surface shipped:
- **Leaf variants:** `TrivialProp(true|false)`, `ProveDlog`, `ProveDhTuple`.
- **Conjecture variants:** `Cand` (parent challenge inherited), `Cor` (XOR-derived last challenge), `Cthreshold` (GF(2^192) polynomial Lagrange interpolation).

9 `VerifyError` codes declared (5 reserved/unreachable in current code but kept for ABI stability).

## Cross-references

- [`facts/ergoscript.md`](./ergoscript.md) — meta + cross-cutting guarantees
- [`facts/ergoscript-wire.md`](./ergoscript-wire.md) — wire format (`parseSigmaBoolean` produces `SigmaBoolean`; `SigmaBooleanParseError` taxonomy lives there)
- [`facts/ergoscript-eval.md`](./ergoscript-eval.md) — evaluator (produces `SValue.SigmaProp`; `CreateProveDlog` / `CreateProveDhTuple` / `Atleast` / `SigmaAnd` / `SigmaOr` eval arms)
- `docs/specs/2026-05-16-ergoscript-phase-2g-medium-design.md` — leaf-verifier design
- `docs/specs/2026-05-17-ergoscript-phase-2g-combinators-design.md` — conjecture-verifier design
