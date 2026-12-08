# fixture-gen

Rust crate that generates deterministic binary and JSON unit fixtures consumed by the TypeScript test suites. It links against `sigma-rust` (branch `integration/ergots`) and `ergo_avltree_rust` so generated fixtures match the Rust reference implementations byte-for-byte.

## Setup

`fixture-gen/Cargo.toml` uses path dependencies pointing to sibling checkouts outside Git:

```toml
ergo-chain-types     = { path = "../external/sigma-rust/ergo-chain-types" }
ergo-merkle-tree     = { path = "../external/sigma-rust/ergo-merkle-tree" }
ergo-nipopow         = { path = "../external/sigma-rust/ergo-nipopow" }
sigma-ser            = { path = "../external/sigma-rust/sigma-ser" }
sigma-util           = { path = "../external/sigma-rust/sigma-util" }
ergotree-ir          = { path = "../external/sigma-rust/ergotree-ir" }
ergotree-interpreter = { path = "../external/sigma-rust/ergotree-interpreter" }
```

To regenerate fixtures from a clean checkout:

```bash
# 1. Check out sigma-rust on the integration/ergots branch and attach it as an
#    untracked worktree at external/sigma-rust.
git clone <sigma-rust-repo-url> <path-to-sigma-rust>
git -C <path-to-sigma-rust> worktree add "$(pwd)/external/sigma-rust" integration/ergots

# 2. Check out ergo_avltree_rust at the pinned commit referenced in Cargo.toml
#    and point the [patch.crates-io] path in fixture-gen/Cargo.toml to it.
git clone https://github.com/ergoplatform/ergo_avltree_rust <path-to-ergo_avltree_rust>
git -C <path-to-ergo_avltree_rust> checkout 879545c
```

## Running

```bash
cd fixture-gen
cargo build --release
cargo run --release
```

From the repo root, `npm run fixtures` runs `cargo run --release`.

## Determinism

Random-property fixtures use `proptest::TestRunner::deterministic()` with fixed seeds. Running `cargo run --release` twice must produce byte-identical output and an empty `git diff` against committed fixtures.
