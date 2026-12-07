import { describe, it, expect } from 'vitest';
import { buildInputContext } from '../src/context';
import { TxValidationError } from '../src/errors';
import type { ContextExtension, ErgoBox, Header, PreHeader } from '../src/types';

// The header supplies the previous state digest for this context.
// The box carries a tree a JVM box could hold: `00 08 d3`, sigmaProp(true).
const selfBox = {
  value: 1000n,
  ergoTreeBytes: new Uint8Array([0x00, 0x08, 0xd3]),
  creationHeight: 1,
  tokens: [],
  registers: {},
  txId: new Uint8Array(32),
  index: 0,
} as unknown as ErgoBox;
const header = { id: new Uint8Array(32), parentId: new Uint8Array(32), stateRoot: new Uint8Array(33) } as unknown as Header;
const preHeader = {
  version: 3,
  parentId: new Uint8Array(32),
  timestamp: 0n,
  nBits: 0,
  height: 100,
  minerPk: new Uint8Array(33),
  votes: new Uint8Array(3),
} as unknown as PreHeader;

describe('buildInputContext — inputExtensions threading (v6 getVarFromInput)', () => {
  it('threads inputExtensions through to ctx.inputExtensions', () => {
    // Per-input context extensions, indexed by input position. getVarFromInput
    // (SContext 101:12) reads ctx.inputExtensions[inputIdx]; without this the
    // evaluator returns None and `.get` throws OptionGet — a false-reject on any
    // cross-input getVarFromInput tx (caught at testnet h=92847).
    const inputExtensions: ContextExtension[] = [{ values: new Map() }, { values: new Map() }];
    const ctx = buildInputContext({
      height: 100,
      selfBox,
      inputs: [selfBox],
      outputs: [],
      dataInputs: [],
      preHeader,
      headers: [header],
      genesisStateDigest: new Uint8Array(33),
      extension: { values: new Map() },
      jitCostLimit: 1_000_000,
      treeVersion: 3,
      constants: [],
      inputExtensions,
      activatedScriptVersion: 2,
    });
    // makeContext normalizes inputExtensions via `.map(toContextExtension)` (eval-API
    // backward-compat, bc8a4e9) → a new-but-deep-equal array, so assert value equality.
    expect(ctx.inputExtensions).toStrictEqual(inputExtensions);
    expect(ctx.inputExtensions?.length).toBe(2);
  });

  it('rejects unlinked adjacent headers and mismatched preHeader.parentId (ErgoLikeContext.scala:86-89)', () => {
    const id1 = new Uint8Array(32).fill(0x11);
    const id2 = new Uint8Array(32).fill(0x22);
    const wrongParent = new Uint8Array(32).fill(0x99);
    const h1 = { id: id1, parentId: wrongParent, stateRoot: new Uint8Array(33) } as unknown as Header;
    const h2 = { id: id2, parentId: new Uint8Array(32), stateRoot: new Uint8Array(33) } as unknown as Header;
    const base = {
      height: 100,
      selfBox,
      inputs: [selfBox],
      outputs: [],
      dataInputs: [],
      preHeader: { ...preHeader, parentId: id1 },
      genesisStateDigest: new Uint8Array(33),
      extension: { values: new Map() },
      jitCostLimit: 1_000_000,
      treeVersion: 3,
      constants: [],
      inputExtensions: [{ values: new Map() }],
      activatedScriptVersion: 2,
    };
    expect(() => buildInputContext({ ...base, headers: [h1, h2] })).toThrow(
      expect.objectContaining({ name: TxValidationError.name, code: 'invalid-header-chain' }),
    );
    expect(() => buildInputContext({ ...base, preHeader: { ...preHeader, parentId: wrongParent }, headers: [h1] })).toThrow(
      expect.objectContaining({ name: TxValidationError.name, code: 'preheader-parent-id-mismatch' }),
    );
  });
});
