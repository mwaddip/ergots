# Releasing — version-bump checklist

Per audit OPS-06: before bumping a package's version or publishing, walk this checklist to keep package metadata, API.md, facts/*.md, and the root README aligned.

## Per-package version bump

For the workspace being released (`@ergots/scorex`, `@ergots/nipopow`, `@ergots/avltree`, `@ergots/ergoscript`, or `@ergots/transaction`):

1. **`packages/<pkg>/package.json`** — bump `version`.
2. **`packages/<pkg>/API.md`** — update the `VERSION` constant row (ergoscript) and any inline "v0.x.y" references.
3. **`packages/<pkg>/src/index.ts`** — update the exported `VERSION` constant (ergoscript only — nipopow and avltree don't export VERSION yet).
4. **`facts/<pkg>.md`** — update the per-slice "Ships in this contract (vX.Y.Z)" line and "Public surface (vX.Y.Z)" header.
5. **Root `README.md`** — update the Packages-table row for the bumped workspace.

## Cross-cutting drift to catch

Walk these per release; each has been the source of a stale claim in a prior audit (see `audit20260519/`):

- **API.md vs implementation.** The package's `API.md` describes the public surface. Re-skim every section and confirm signatures, error codes, and behavioral notes match `src/` and `test/` reality. Audit findings ERG-09 / ERG-10 / NIP-06 / NIP-13 / AVL-06 all involved drift here.
- **facts/*.md vs sigma-rust source.** When the underlying spec lands new behavior or a stricter invariant, our facts file must reflect it. Audit finding NIP-04 caught the inverse — facts overcommitted to `prefix.length >= 1` and `suffixTail.length === k - 1` that sigma-rust does not enforce.
- **Test counts in docs.** README and facts mention specific test totals (e.g. "156 tests, 50 corpus fixtures"). Re-pin to the actual count post-bump.
- **External-Rust SHAs.** Both `~/projects/sigma-rust/sigma-rust` and `~/projects/ergo_avltree_rust/` are pinned in fixture-gen comments. Bump those SHAs in the fixture-gen header AND in the project CLAUDE.md when they change.

## Pre-publish dry-run

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run --workspace @ergots/<pkg>
```

Inspect the dry-run tarball listing:
- LICENSE must be present (audit AVL-07).
- No `~/projects/...` path leaks in `dist/*.d.ts` (audit OPS-04 — sourcemap emission was disabled to eliminate the main source of these).

## Cross-package version coupling

`@ergots/ergoscript` declares `@ergots/avltree` as a runtime dependency, pinned exactly to the workspace's avltree version (`0.8.0`). With the two equal, npm links the workspace package, and ergoscript builds, tests and is graded against it.

**When the pin and the workspace's avltree version differ**, npm installs the pinned version from the registry under `packages/ergoscript/node_modules/@ergots/avltree`, and ergoscript resolves that copy ahead of the workspace link: its tests then run against the registry's avltree, whatever `packages/avltree` holds. So bump the two together: set the pin to the new avltree version in the same commit that bumps `packages/avltree/package.json`, then `npm install` and check the resolution before running the gates:

```bash
ls packages/ergoscript/node_modules/@ergots 2>/dev/null   # prints nothing: no registry copy
(cd packages/ergoscript && node --input-type=module -e "console.log(import.meta.resolve('@ergots/avltree'))")
# prints .../packages/avltree/dist/index.js
```

A registry copy left by an earlier install stays on disk after the pin changes; remove `packages/ergoscript/node_modules/@ergots/avltree` and run `npm install` again.

`@ergots/transaction` pins `@ergots/ergoscript` and `@ergots/scorex` exactly, and tsup leaves both external, so the published transaction imports whatever the registry holds at those versions. When transaction starts using a new export of either, as it did with ergoscript's `violatesCheckV6Type` and `sValueStructuralEq` (2026-09-27), publishing transaction alone breaks it at module load. Release in dependency order:

1. Bump the dependency (e.g. ergoscript: `package.json`, the `VERSION` constant in `src/index.ts`, `API.md`, the `facts/` version lines), build, test and publish it.
2. Update transaction's pin to exactly that version and bump transaction itself. A new error code breaks consumers' exhaustive `switch`es, so it is a minor bump.
3. `npm install` so the workspace link resolves again, then `npm run build`, `npm test`, `npm pack --dry-run --workspace @ergots/transaction`, and publish.

The same holds between ergoscript, nipopow, and scorex: both pin `@ergots/scorex` exactly and import it at module load. Release in the order **scorex → ergoscript / nipopow → transaction**:

1. **scorex.** `ByteReader` gains `peekU8`, the `position` setter and the negative `readBytes` guard, `ReaderError` gains `'position-out-of-range'`, `parseHeader` / `serializeHeader` / `deriveHeaderId` / `parseAutolykosSolution` / `serializeAutolykosSolution` gain the `format` option (`HeaderWireFormat`: `'sigma'` default, changing v1 `d = 0` serialization from `01 00` to `00`, vs `'node'` keeping `01 00` and accepting wide v1 `powDistance`) alongside `validatePoint`, and `headerBytesOf` is exported. The new code and default `'sigma'` v1 `d = 0` serialization make it a minor bump. Build, test and publish it.
2. **ergoscript.** Its tree parse calls `peekU8` and the `position` setter, and its `SHeader` codec relies on scorex's default `'sigma'` v1 `d = 0` encoding (`00`) and wide v1 `powDistance` handling, so pin scorex to exactly the version from step 1. It gains exports (`boxTreeOf`, `reencodeTreeBytes`, `seedBoxTree`, `boxBytesOf`, `boxIdOf`, `ExprTpeError`, `MAX_PROPOSITION_SIZE`, the `ParseTreeOptions` type) and error codes, so it is a minor bump. Build, test and publish it.
3. **nipopow.** Its proof-header and node-header codecs pass `validatePoint` and `format: 'node'` to scorex's `parseHeader` / `serializeHeader` / `deriveHeaderId`, so pin scorex to exactly the version from step 1 (publishing against registry `0.3.0` would silently ignore both `validatePoint` and `format: 'node'`, failing open on malformed header points and rejecting wide v1 `powDistance`). It exports `parseNodeHeader` and `parseNodeHeaderFromReader`, and `ProofParseError` gains `'invalid-header-point'`, so it is a minor bump. Build, test and publish it.
4. **transaction.** It imports `boxTreeOf`, `reencodeTreeBytes`, `boxIdOf` and `boxBytesOf` from ergoscript, and its context-extension read calls scorex's `peekU8`, so pin both to exactly the versions from steps 1 and 2. `TxParseError` gains `'output-tree-not-reencodable'` and `TxValidationErrorCode` gains `'invalid-header-chain'` and `'preheader-parent-id-mismatch'`, so it is a minor bump. Then follow step 3 of the list above.

## CI gate (future)

A `docs-sync` CI job that automates the API.md ↔ package.json version check is a follow-up. Today the gate is this checklist. If a release lands with drift, treat it as a regression of the OPS-06 audit finding and re-run the cleanup commits in `audit20260519/findings-supply-chain-and-docs.md`.

## Dev-dep advisory tracking (OPS-02)

`npm audit --omit=optional` reports 5 moderate-severity advisories rooted at `esbuild <= 0.24.2` (GHSA-67mh-4wv8-2f99 — "dev server can be queried by any origin"), reaching us via `vite → @vitest/mocker → vitest 2.x`.

- **Impact assessment:** the vulnerability affects esbuild's *dev server*. Our test runs use vitest in `run` (non-watch) mode for both local commands (`npm test`) and CI; neither exposes the dev server. The advisory is real but our exposure is effectively zero — the dev server is never started.
- **Upgrade plan (deferred):** the npm-suggested fix is `vitest@4.1.6`, a two-major-version jump from our 2.x pin. Plan:
  1. Branch off `master`. Bump vitest to `^4.0.0` in each package.json + the workspace root.
  2. `npm install` then `npm test` per workspace. Expect failures from vitest 4's API changes (mock API, snapshot format, test-context type signatures). Resolve per-failure.
  3. Re-run mutation tests (avltree, ergoscript-parse-mutation, ergoscript-eval-mutation) to confirm kill rates hold.
  4. Re-run cross-runtime (vitest.browser.config.ts) under jsdom; vitest 4 may have rebooted the browser-env config shape.
  5. CI: update `.github/workflows/ci.yml` if needed.
  6. Land in a single dedicated commit so revert is one-step if regressions surface.

Until the upgrade lands, the CI workflow's `audit` job runs `continue-on-error: true` so the advisory remains visible without blocking PRs (see `.github/workflows/ci.yml`).
