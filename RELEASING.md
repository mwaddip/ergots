# Releasing

Checklist for bumping versions and preparing `@ergots/*` packages for npm publication.

## Per-package version bump

For each workspace being released (`@ergots/scorex`, `@ergots/avltree`, `@ergots/nipopow`, `@ergots/ergoscript`, or `@ergots/transaction`):

1. **`packages/<pkg>/package.json`**: bump `version`.
2. **`packages/ergoscript/src/index.ts`**: update the exported `VERSION` constant (when releasing `@ergots/ergoscript`).
3. **`packages/<pkg>/API.md`**: update the `VERSION` row and any version references where present (`@ergots/scorex` documents its API in `facts/scorex.md`).
4. **`facts/<pkg>.md`**: update internal dependency version pins and version references where present.
5. **Root `README.md` and `CLAUDE.md`**: update package version and test count entries.

## Cross-cutting checks

- **`API.md` vs implementation:** confirm every exported signature, type, error code, and behavioral note matches `src/` and `test/`.
- **`facts/*.md` vs references:** confirm bounds, invariants, and JVM/Rust divergence notes match the current code.
- **Test counts:** update exact per-package and total test counts in root `README.md`.
- **Reference SHAs:** keep pinned `sigma-state`, `ergo-core`, `sigma-rust`, and `ergo_avltree_rust` commits aligned across `fixture-gen/` and `facts/`.

## Pre-publish verification

```bash
npm run build
npm run typecheck
npm test
npm run test:browser -w @ergots/<pkg>
npm pack --dry-run -w @ergots/<pkg>
```

Inspect every dry-run tarball listing:

- `LICENSE` is present.
- `dist/*.d.ts` contains no `.map` files and no local or home-rooted filesystem paths.

## Cross-package version coupling and publish order

Workspace packages pin their internal `@ergots/*` dependencies to exact versions, and `tsup` leaves those dependencies external.

When a workspace pin matches the local workspace `version`, npm links the local workspace package. When a pin differs, npm installs the older version from the registry under `packages/<consumer>/node_modules/@ergots/`, causing builds and tests to run against the registry copy.

Always bump coupled packages and their internal pins together, run `npm install`, and confirm local resolution before testing:

```bash
ls packages/*/node_modules/@ergots 2>/dev/null   # must print nothing
node --input-type=module -e "console.log(import.meta.resolve('@ergots/avltree'))"
# must resolve to .../packages/avltree/dist/index.js
```

Publish in DAG dependency order:

1. **`@ergots/scorex`** and **`@ergots/avltree`**: independent leaves with no internal `@ergots/*` dependencies; build, test, and publish first.
2. **`@ergots/nipopow`**: pin `@ergots/scorex` to the published version; build, test, and publish.
3. **`@ergots/ergoscript`**: pin `@ergots/scorex` and `@ergots/avltree` to the published versions; build, test, and publish.
4. **`@ergots/transaction`**: pin `@ergots/scorex` and `@ergots/ergoscript` to the published versions; build, test, and publish.

## Dev-dependency advisory tracking

`npm audit --omit=optional` reports moderate-severity advisories rooted at `esbuild <= 0.24.2` (dev server origin check), reached via `vite` -> `@vitest/mocker` -> `vitest` 2.x.

- **Impact:** affects esbuild's dev server only. Local tests and CI run vitest in non-watch `run` mode and never start the dev server.
- **CI behavior:** the `audit` job runs with `continue-on-error: true` in `.github/workflows/ci.yml` so advisories stay visible without blocking PRs.
- **Upgrade path:** upgrading to `vitest` 4.x is a breaking major jump requiring mock, snapshot, mutation-test, and jsdom browser-config updates across all workspaces.
