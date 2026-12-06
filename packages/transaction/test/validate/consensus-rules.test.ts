import { describe, it, expect } from 'vitest';
import { ByteReader, ByteWriter, ReaderError } from '@ergots/scorex';
import { parseSValue, serializeSValue } from '@ergots/ergoscript';
import type { ErgoBox, SValue } from '@ergots/ergoscript';
import { checkStructural, computeBoxId } from '../../src/validate/stateful';
import { validateStateless } from '../../src/validate/stateless';
import {
  rentOutputIndicesDistinct,
  STORAGE_RENT_DISTINCT_OUTPUTS_ACTIVATION_HEIGHT,
} from '../../src/validate/storage-rent';
import { parseTransaction } from '../../src/wire/transaction';
import { TxValidationError } from '../../src/errors';
import { DEFAULT_PARAMETERS } from '../../src/params';
import type { ErgoBoxCandidate, ErgoLikeTransaction, Input, StatefulDeps } from '../../src/types';

const G = [
  0x02, 0x79, 0xbe, 0x66, 0x7e, 0xf9, 0xdc, 0xbb, 0xac, 0x55, 0xa0, 0x62, 0x95, 0xce, 0x87, 0x0b, 0x07,
  0x02, 0x9b, 0xfc, 0xdb, 0x2d, 0xce, 0x28, 0xd9, 0x59, 0xf2, 0x81, 0x5b, 0x16, 0xf8, 0x17, 0x98,
];
const P2PK_TREE = new Uint8Array([0x00, 0x08, 0xcd, ...G]);

function mkBox(
  value: bigint,
  creationHeight = 1,
  tokens: { id: Uint8Array; amount: bigint }[] = [],
  index = 0,
): ErgoBox {
  return {
    value,
    ergoTreeBytes: P2PK_TREE,
    creationHeight,
    tokens,
    registers: {},
    txId: new Uint8Array(32).fill(index + 1),
    index,
  };
}

function mkCandidate(
  value: bigint,
  creationHeight = 1,
  tokens: { id: Uint8Array; amount: bigint }[] = [],
): ErgoBoxCandidate {
  return { value, ergoTreeBytes: P2PK_TREE, creationHeight, tokens, registers: {} };
}

function mkInput(b: ErgoBox, extEntries: [number, { tpe: any; value: SValue }][] = []): Input {
  return {
    boxId: computeBoxId(b),
    spendingProof: {
      proofBytes: new Uint8Array(),
      contextExtension: { values: new Map(extEntries) },
    },
  };
}

function mkDeps(
  inputBoxes: ErgoBox[],
  height = 10,
  dataInputBoxes: ErgoBox[] = [],
  version = 3,
): StatefulDeps {
  return {
    inputBoxes,
    dataInputBoxes,
    stateContext: {
      headers: [],
      genesisStateDigest: new Uint8Array(33),
      preHeader: { height, version } as any,
      parameters: { blockVersion: version },
    },
  };
}

function captureTxValidationError(fn: () => void): TxValidationError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(TxValidationError);
    return e as TxValidationError;
  }
  throw new Error('expected TxValidationError');
}

const PARAMS_V3 = { ...DEFAULT_PARAMETERS, blockVersion: 3 };

describe('TX-01: txPositiveAssets (Rule 108) and token amount bounds', () => {
  it('rejects output token with zero amount', () => {
    const tid = new Uint8Array(32).fill(0xaa);
    const ib = [mkBox(1_000_000n, 1, [{ id: tid, amount: 5n }])];
    const tx: ErgoLikeTransaction = {
      inputs: [mkInput(ib[0]!)],
      dataInputs: [],
      outputCandidates: [mkCandidate(1_000_000n, 1, [{ id: tid, amount: 0n }])],
    };
    expect(captureTxValidationError(() => checkStructural(tx, mkDeps(ib), PARAMS_V3)).code).toBe(
      'token-amount-invalid',
    );
  });

  it('rejects output token with negative amount', () => {
    const tid = new Uint8Array(32).fill(0xab);
    const ib = [mkBox(1_000_000n, 1, [{ id: tid, amount: 5n }])];
    const tx: ErgoLikeTransaction = {
      inputs: [mkInput(ib[0]!)],
      dataInputs: [],
      outputCandidates: [mkCandidate(1_000_000n, 1, [{ id: tid, amount: -1n }])],
    };
    expect(captureTxValidationError(() => checkStructural(tx, mkDeps(ib), PARAMS_V3)).code).toBe(
      'token-amount-invalid',
    );
  });

  it('rejects minting a zero-amount token even with first input box id', () => {
    const ib = [mkBox(1_000_000n, 1)];
    const firstId = computeBoxId(ib[0]!);
    const tx: ErgoLikeTransaction = {
      inputs: [mkInput(ib[0]!)],
      dataInputs: [],
      outputCandidates: [mkCandidate(1_000_000n, 1, [{ id: firstId, amount: 0n }])],
    };
    expect(captureTxValidationError(() => checkStructural(tx, mkDeps(ib), PARAMS_V3)).code).toBe(
      'token-amount-invalid',
    );
  });

  it('rejects negative input box token amount, allows zero-amount constructed input token', () => {
    const tid = new Uint8Array(32).fill(0xac);
    // Round-trip an SBox so it carries retained bytes for computeBoxId, then inject a negative token entry.
    const w = new ByteWriter();
    serializeSValue({ tag: 'SBox' }, { kind: 'Box', value: mkBox(1_000_000n, 1) }, 0, w);
    const parsed = parseSValue({ tag: 'SBox' }, 0, new ByteReader(w.toBytes()), new Map());
    if (parsed.kind !== 'Box') throw new Error('expected Box');
    parsed.value.tokens.push({ id: tid, amount: -2n });
    const badIn = [parsed.value];
    const badTx: ErgoLikeTransaction = {
      inputs: [mkInput(badIn[0]!)],
      dataInputs: [],
      outputCandidates: [mkCandidate(1_000_000n, 1)],
    };
    expect(captureTxValidationError(() => checkStructural(badTx, mkDeps(badIn), PARAMS_V3)).code).toBe(
      'token-amount-invalid',
    );

    const zeroIn = [mkBox(1_000_000n, 1, [{ id: tid, amount: 0n }])];
    const okTx: ErgoLikeTransaction = {
      inputs: [mkInput(zeroIn[0]!)],
      dataInputs: [],
      outputCandidates: [mkCandidate(1_000_000n, 1)],
    };
    expect(() => checkStructural(okTx, mkDeps(zeroIn), PARAMS_V3)).not.toThrow();
  });

  it('accepts positive minted token matching first input box id', () => {
    const ib = [mkBox(1_000_000n, 1)];
    const firstId = computeBoxId(ib[0]!);
    const tx: ErgoLikeTransaction = {
      inputs: [mkInput(ib[0]!)],
      dataInputs: [],
      outputCandidates: [mkCandidate(1_000_000n, 1, [{ id: firstId, amount: 1n }])],
    };
    expect(() => checkStructural(tx, mkDeps(ib), PARAMS_V3)).not.toThrow();
  });
});

describe('TX-02: txRentDistinctOutputs (Rule 125, height >= 1_885_000)', () => {
  const b0 = mkBox(1_000_000n, 1, [], 0);
  const b1 = mkBox(1_000_000n, 1, [], 1);

  const txWithVar127 = (v0: [any, SValue], v1: [any, SValue]): ErgoLikeTransaction => ({
    inputs: [
      mkInput(b0, [[127, { tpe: v0[0], value: v0[1] }]]),
      mkInput(b1, [[127, { tpe: v1[0], value: v1[1] }]]),
    ],
    dataInputs: [],
    outputCandidates: [mkCandidate(2_000_000n, 1)],
  });

  it('allows duplicate var 127 below activation height 1,885,000', () => {
    const tx = txWithVar127(
      [{ tag: 'SShort' }, { kind: 'Short', value: 0 }],
      [{ tag: 'SShort' }, { kind: 'Short', value: 0 }],
    );
    expect(rentOutputIndicesDistinct(tx, STORAGE_RENT_DISTINCT_OUTPUTS_ACTIVATION_HEIGHT - 1)).toBe(true);
    expect(() =>
      checkStructural(tx, mkDeps([b0, b1], STORAGE_RENT_DISTINCT_OUTPUTS_ACTIVATION_HEIGHT - 1), PARAMS_V3),
    ).not.toThrow();
  });

  it('rejects duplicate var 127 at height >= 1,885,000 even for non-rent inputs', () => {
    const tx = txWithVar127(
      [{ tag: 'SShort' }, { kind: 'Short', value: 0 }],
      [{ tag: 'SShort' }, { kind: 'Short', value: 0 }],
    );
    expect(rentOutputIndicesDistinct(tx, STORAGE_RENT_DISTINCT_OUTPUTS_ACTIVATION_HEIGHT)).toBe(false);
    expect(
      captureTxValidationError(() =>
        checkStructural(tx, mkDeps([b0, b1], STORAGE_RENT_DISTINCT_OUTPUTS_ACTIVATION_HEIGHT), PARAMS_V3),
      ).code,
    ).toBe('duplicate-rent-output-index');
  });

  it('uses Scala boxed integral equality across Byte/Short/Int/Long', () => {
    const pairs: [[any, SValue], [any, SValue]][] = [
      [[{ tag: 'SByte' }, { kind: 'Byte', value: 0 }], [{ tag: 'SShort' }, { kind: 'Short', value: 0 }]],
      [[{ tag: 'SShort' }, { kind: 'Short', value: 7 }], [{ tag: 'SInt' }, { kind: 'Int', value: 7 }]],
      [[{ tag: 'SInt' }, { kind: 'Int', value: 42 }], [{ tag: 'SLong' }, { kind: 'Long', value: 42n }]],
      [
        [{ tag: 'STuple', items: [{ tag: 'SByte' }, { tag: 'SInt' }] }, { kind: 'Tuple', items: [{ kind: 'Byte', value: 1 }, { kind: 'Int', value: 2 }] }],
        [{ tag: 'STuple', items: [{ tag: 'SShort' }, { tag: 'SLong' }] }, { kind: 'Tuple', items: [{ kind: 'Short', value: 1 }, { kind: 'Long', value: 2n }] }],
      ],
    ];
    for (const [v0, v1] of pairs) {
      expect(rentOutputIndicesDistinct(txWithVar127(v0, v1), 1_885_000)).toBe(false);
    }
  });

  it('treats BigInt(0) and Long(0) as distinct (Scala CBigInt != java.lang.Long)', () => {
    const tx = txWithVar127(
      [{ tag: 'SBigInt' }, { kind: 'BigInt', value: 0n }],
      [{ tag: 'SLong' }, { kind: 'Long', value: 0n }],
    );
    expect(rentOutputIndicesDistinct(tx, 1_885_000)).toBe(true);
    expect(() => checkStructural(tx, mkDeps([b0, b1], 1_885_000), PARAMS_V3)).not.toThrow();
  });

  it('accepts distinct var 127 values and rejects duplicate non-integral values', () => {
    const distinctTx = txWithVar127(
      [{ tag: 'SShort' }, { kind: 'Short', value: 0 }],
      [{ tag: 'SShort' }, { kind: 'Short', value: 1 }],
    );
    expect(() => checkStructural(distinctTx, mkDeps([b0, b1], 1_885_000), PARAMS_V3)).not.toThrow();

    const dupBoolTx = txWithVar127(
      [{ tag: 'SBoolean' }, { kind: 'Boolean', value: true }],
      [{ tag: 'SBoolean' }, { kind: 'Boolean', value: true }],
    );
    expect(
      captureTxValidationError(() => checkStructural(dupBoolTx, mkDeps([b0, b1], 1_885_000), PARAMS_V3)).code,
    ).toBe('duplicate-rent-output-index');
  });

  it('distinguishes empty Coll values with different JVM element types (Coll[Byte]() != Coll[Int]())', () => {
    const distinctColls = txWithVar127(
      [{ tag: 'SColl', elem: { tag: 'SByte' } }, { kind: 'Coll', elem: { tag: 'SByte' }, items: [] }],
      [{ tag: 'SColl', elem: { tag: 'SInt' } }, { kind: 'Coll', elem: { tag: 'SInt' }, items: [] }],
    );
    expect(rentOutputIndicesDistinct(distinctColls, 1_885_000)).toBe(true);
    expect(() => checkStructural(distinctColls, mkDeps([b0, b1], 1_885_000), PARAMS_V3)).not.toThrow();

    const dupColls = txWithVar127(
      [{ tag: 'SColl', elem: { tag: 'SByte' } }, { kind: 'Coll', elem: { tag: 'SByte' }, items: [] }],
      [{ tag: 'SColl', elem: { tag: 'SByte' } }, { kind: 'Coll', elem: { tag: 'SByte' }, items: [] }],
    );
    expect(rentOutputIndicesDistinct(dupColls, 1_885_000)).toBe(false);
    expect(
      captureTxValidationError(() => checkStructural(dupColls, mkDeps([b0, b1], 1_885_000), PARAMS_V3)).code,
    ).toBe('duplicate-rent-output-index');
  });
});

describe('TX-03: txDataInputsUnique (Rule 110, height >= 1_885_000)', () => {
  const ib = [mkBox(1_000_000n, 1, [], 0)];
  const dA = mkBox(500_000n, 1, [], 10);
  const dB = mkBox(500_000n, 1, [], 11);

  const txWithData = (dataBoxes: ErgoBox[]): ErgoLikeTransaction => ({
    inputs: [mkInput(ib[0]!)],
    dataInputs: dataBoxes.map((b) => ({ boxId: computeBoxId(b) })),
    outputCandidates: [mkCandidate(1_000_000n, 1)],
  });

  it('allows repeated data inputs below height 1,885,000', () => {
    const data = [dA, dA, dA];
    expect(() => checkStructural(txWithData(data), mkDeps(ib, 1_884_999, data), PARAMS_V3)).not.toThrow();
  });

  it('allows at most one duplicate pair ([A, A] and [A, A, B]) at height >= 1,885,000', () => {
    for (const data of [[dA, dA], [dA, dA, dB]]) {
      expect(() => checkStructural(txWithData(data), mkDeps(ib, 1_885_000, data), PARAMS_V3)).not.toThrow();
    }
  });

  it('rejects triple ([A, A, A]) and two duplicate pairs ([A, A, B, B]) at height >= 1,885,000', () => {
    for (const data of [[dA, dA, dA], [dA, dA, dB, dB]]) {
      expect(
        captureTxValidationError(() => checkStructural(txWithData(data), mkDeps(ib, 1_885_000, data), PARAMS_V3)).code,
      ).toBe('duplicate-data-inputs');
    }
  });
});

describe('TX-07: stateless txNegativeOutput (Rule 105) and IO upper bounds (Rules 102-104)', () => {
  const out = (value: bigint): ErgoBoxCandidate => ({
    value,
    ergoTreeBytes: new Uint8Array([0, 8, 0xd3]),
    creationHeight: 1,
    tokens: [],
    registers: {},
  });
  const inp = (id: number): Input => ({
    boxId: new Uint8Array(32).fill(id & 0xff),
    spendingProof: { proofBytes: new Uint8Array(), contextExtension: { values: new Map() } },
  });

  it('rejects negative output value and canceling negative+overflow pair', () => {
    const txNeg: ErgoLikeTransaction = { inputs: [inp(1)], dataInputs: [], outputCandidates: [out(-1n)] };
    expect(captureTxValidationError(() => validateStateless(txNeg)).code).toBe('output-value-negative');

    const txCancel: ErgoLikeTransaction = {
      inputs: [inp(1)],
      dataInputs: [],
      outputCandidates: [out(-1n), out((1n << 63n))],
    };
    expect(captureTxValidationError(() => validateStateless(txCancel)).code).toBe('output-value-negative');
  });

  it('rejects single output value above I64_MAX', () => {
    const tx: ErgoLikeTransaction = {
      inputs: [inp(1)],
      dataInputs: [],
      outputCandidates: [out(1n << 63n)],
    };
    expect(captureTxValidationError(() => validateStateless(tx)).code).toBe('output-sum-overflow');
  });

  it('rejects inputs, dataInputs, and outputs exceeding 0x7fff', () => {
    const manyInputs = new Array<Input>(0x8000);
    for (let i = 0; i < 0x8000; i++) manyInputs[i] = inp(i);
    expect(
      captureTxValidationError(() =>
        validateStateless({ inputs: manyInputs, dataInputs: [], outputCandidates: [out(1n)] }),
      ).code,
    ).toBe('inputs-too-many');

    const manyData = new Array(0x8000).fill({ boxId: new Uint8Array(32) });
    expect(
      captureTxValidationError(() =>
        validateStateless({ inputs: [inp(1)], dataInputs: manyData, outputCandidates: [out(1n)] }),
      ).code,
    ).toBe('data-inputs-too-many');

    const manyOutputs = new Array<ErgoBoxCandidate>(0x8000).fill(out(1n));
    expect(
      captureTxValidationError(() =>
        validateStateless({ inputs: [inp(1)], dataInputs: [], outputCandidates: manyOutputs }),
      ).code,
    ).toBe('outputs-too-many');
  });
});

describe('TX-08: incremental parsing avoids upfront Array pre-allocation on truncated wire buffers', () => {
  it('fails fast with ReaderError(truncated) on huge declared counts', () => {
    const wIn = new ByteWriter();
    wIn.writeVlqU(0x7fff); // 32767 inputs, 0 bytes following
    expect(() => parseTransaction(wIn.toBytes(), { activated: 3, ergoTree: 3 })).toThrow(ReaderError);

    // 1 valid minimal input, then 32767 dataInputs with 0 bytes following
    const wData = new ByteWriter();
    wData.writeVlqU(1);
    wData.writeBytes(new Uint8Array(32).fill(1));
    wData.writeVlqU(0);
    wData.writeU8(0);
    wData.writeVlqU(0x7fff);
    expect(() => parseTransaction(wData.toBytes(), { activated: 3, ergoTree: 3 })).toThrow(ReaderError);

    // 1 valid input, 0 dataInputs, 0x3fff tokens with 0 bytes following
    const wTok = new ByteWriter();
    wTok.writeVlqU(1);
    wTok.writeBytes(new Uint8Array(32).fill(1));
    wTok.writeVlqU(0);
    wTok.writeU8(0);
    wTok.writeVlqU(0);
    wTok.writeVlqU(0x3fff);
    expect(() => parseTransaction(wTok.toBytes(), { activated: 3, ergoTree: 3 })).toThrow(ReaderError);

    // 1 valid input, 0 dataInputs, 0 tokens, 0x7fff outputs with 0 bytes following
    const wOut = new ByteWriter();
    wOut.writeVlqU(1);
    wOut.writeBytes(new Uint8Array(32).fill(1));
    wOut.writeVlqU(0);
    wOut.writeU8(0);
    wOut.writeVlqU(0);
    wOut.writeVlqU(0);
    wOut.writeVlqU(0x7fff);
    expect(() => parseTransaction(wOut.toBytes(), { activated: 3, ergoTree: 3 })).toThrow(ReaderError);
  });
});
