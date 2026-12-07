import { describe, expect, it } from 'vitest';
import { ByteWriter, serializeHeader, serializeHeaderWithoutPow, type Header } from '@ergots/scorex';
import { serializeSValue, type ContextExtension, type ErgoBox } from '@ergots/ergoscript';
import {
  TxValidationError,
  serializeTransaction,
  validateStateful,
  type ErgoLikeTransaction,
  type StatefulDeps,
} from '../../src/index';
import { computeBoxId } from '../../src/validate/stateful';
import { buildInputContext } from '../../src/context';
import { bytesToHex, hexToBytes } from '../_helpers';
import { parseNodeHeader, santaTxInputs, type SantaTxEntry } from './_santa-tx';

// SANTA 16d486b, vectors/transaction/v6/authored/substconstants-lift.json,
// substconstants-lift-spend-headers9-nocon-v3-a3#63. The JVM accepts at cost 12118.
const spend: SantaTxEntry = {
  name: "substconstants-lift-spend-headers9-nocon-v3-a3#63",
  tx_bytes_hex: "01593df82b10d993253a0e93b0505beb7568ca426fb85868196f8480b19bd087b300000000018094ebdc030008d3010000",
  input_boxes_hex: ["8094ebdc030b1bd191b1740e0410007300100900020406080a0c0e10db6502fe04000100003ada3aef1ee33eb61927cc579111a0ccf2c50e706118dfef1f6e5e0233e0d2b200"],
  data_input_boxes_hex: [],
  headers_hex: [
    "04c1caac521fe75f5af2aeda4f5acd787293f23209b465bed62d1851d2d4994a784d41efc816f855d9d6e3cab68be6453b1d7c9a5a815016bcecd68f05509dc194a36723709ba917c6d25a3d9affd01f6caabbee498db075fc83e3ab4ccc4137554594ba1b326d52cb4016a5920da9beffc00aa7048e145ac6cbac616c18de7d7e00c0fda7df97317fee7f826c9c972c1988ec589ae8a994a1c5dc3dbf2d5d473a586cf0ec631c3f07000000bf9440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f817989225fc410e1f522e",
    "04fba7b5a3a9329c9b5004565d39d389a92728234a7b3dd57787e952216313211657e97c8d17edd231cd3615ab90e5f8dda56dfe980b3d04760f91b8795b7038f2caf1db5a8dab61a6a4527e0d6c86de887cba6ab6682ae1cb210ca8e6c547b6a29ac538923511ab00321d46b9340194aa0f2c802f1f2ac15edd6e3fb414ae95620080d4a0df9731525db7fb27f763c83d3010f310b818c0c2ee0f0d0c4172b6edc7f4008990208e07000000be9440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798b5c965dbe72a3e11",
    "04d71dbbd6aaa111efd1314b2ead5af0db3c738605cc089548e9ce918eb2065901dff9fdef3f61dd893b676271eb3661558f128927f85a4a70288851cc01149523e6ee2d8927d125d07bf5f9d2f3627b9c916c0149f548f3750d0a94fffbfe1604fa61657937ba46b47ccb752740c8725df666a0b1fab1cdd878037140df797abe00c0aa99df9731b5aebfa58e19cb68652782616fbc65ee1f20ddfc5aa2d678049a0609097c463507000000bd9440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798b3683ebd96f50b61",
    "04b9436017aa6f0e7e64a6f7ea3d3ed57c15ea93fc981c43ea3831eb5d24a821ca6c89208914bdfcfa01fc6be432a09145619d0b6d93f903137039e7c33467c16f342ccf5f126b33581979958f159ed17c0dbd0bb646d680fc0cd8f5f916aba1804d82c0cb7f07ba596d009b868b05b6ef2604964cf50153f6ec600e16c6e01e5300808192df97316d1cb58448e2ca5c4f6a9c41fc290686259b7f26dc3c63c7c46f77e5900ec66007000000bc9440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f817983c4bf69345b88459",
    "04ed6e0d182dc6819e5d22acfcb114482604261245752dd224ac450f93a374c544c4f8942fef53cae03e6f4304a3e33f9e4de5af43b67170c91f32f8d4719646863e4677fdaec79fb86aad09c05041b4e07bd1b716e9b07dbe4cf55422be85beda604719bf6b5d4a1a144d687664337399e4490e963e38e8bf373a3575923717a800c0d78adf97317aa177ac41e27f9d5199e6eeb93d6f24ff70f991e2c5d04d983fd5ebdba188ef07000000bb9440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798bcee599c779fc0fa",
    "0447115aea6bc613486f5943f30cc6ee4295150204e2d14c1ff2acb2173fe240020213940327a4e1f84703e993eee4938cbf4d772a62742dce9b8ef37d9f4bb91d23ffdaa2516778331153d666aa732d2b4dccb569a8cfff97f2a88c1a2b4f25a0be18fdc6880b9316bf32a8e731a3067f713173a9093fd515cdd20ec6c644f2190080ae83df97319c64e04ff8b4d062710115604d79e00eedd94dffa317322541ec952895a30f5b07000000ba9440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f8179839f349029be38ce4",
    "04781296915c76389f11eb0346276ab02577e22033b7faa062114d99e5462858a90f61445d623e935c28037c0ae3e4395b68ba2fc30082e8e47c262c618a520382f13a69ffc175cefaf7a81b9aa9e5eebd8176a0f5f6a9c55d55edaa15563a6da983323a723f95427ea84697dbcb6c2d34e9b07937fbb4d04fdc8591443f28473700c084fcde973118901dc8f566b4c85d7ace85e51509585f9fbd7dd922a7042b97349db1a4246a07000000b99440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ef17cca94bf415ed",
    "046d1ff4439a835bbd9503c3a76571fa516bc83996b34de61f1baa97a4f0e06ae46334159eb1cafe53d00b2ee85427b29774f84cd86639917b80aa0b00d777957ba8fe41c2e2db5eedcea6ab003779b7904373923208e280c613759f714c0ccc9877fbdef606e6da97c11f3878093a84dcad5caab5def1046c8f5945699be99ced0080dbf4de9731811d928dcb52ba641fda8b7f9b99286eb364faf6807f2c3588956db9c05180c707000000b89440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f8179864ab88b755197af6",
    "0470412fafeea326a283a405fa0747599dd4dea48a6a99d9d13663720152453e22f890b200cdcb7437da1359556a5c5c77dad25115406026271581740ba2cdcd0464efe064fc410db364e5d6f18abd798db39ab4420facdcc24fcce934f4a1e5c7d9a4b1abbb9f967b478cf5d9eb7e211031961132d9deb80816f6b3bc4444255c00c0b1edde9731175467cdb83a812d33adeebced82b7ed2a7ebe9f2fcd4bb61d52135bd5a150ff07000000b79440000000000279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798d85a6b82d6a0d208",
  ],
  preHeader: {
    version: 4,
    parentId: "11d13a2450fd4a5eed3efd0d319afa093bd943a1f4e43c56bcdcb083dc3b0e0e",
    timestamp: "1690001200000",
    nBits: 117440512,
    height: 1051200,
    minerPk: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    votes: "000000",
  },
  parameters: {
    maxBlockCost: 1000000,
    storageFeeFactor: 1250000,
    minValuePerByte: 360,
    inputCost: 2000,
    dataInputCost: 100,
    outputCost: 100,
    tokenAccessCost: 100,
  },
  expected: { valid: true, cost: 12118, reason: null },
};

it('spends with one substitution position for each of the nine script headers', () => {
  const { tx, deps } = santaTxInputs(spend);
  expect(validateStateful(tx, deps)).toBe(spend.expected.cost);
});

it('uses the genesis state digest when the script header window is empty', () => {
  const { deps } = santaTxInputs(spend);
  const { genesisStateDigest } = deps.stateContext;
  const preHeader = { ...deps.stateContext.preHeader, height: 1, parentId: new Uint8Array(32) };
  const ctx = buildInputContext({
    height: preHeader.height,
    selfBox: deps.inputBoxes[0]!,
    inputs: deps.inputBoxes,
    outputs: [],
    dataInputs: [],
    preHeader,
    headers: [],
    genesisStateDigest,
    extension: { values: new Map() },
    jitCostLimit: 100_000,
    treeVersion: 0,
    constants: [],
    inputExtensions: [],
    activatedScriptVersion: 0,
  });
  expect(ctx.lastBlockUtxoRootHash?.digest).toEqual(genesisStateDigest);
});

const GEN_PK = hexToBytes('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');

function makeV1HeaderHex(powDistance: bigint, format: 'node' | 'sigma' = 'node'): string {
  const header: Header = {
    version: 1,
    id: new Uint8Array(32),
    parentId: new Uint8Array(32),
    adProofsRoot: new Uint8Array(32),
    stateRoot: new Uint8Array(33),
    transactionRoot: new Uint8Array(32),
    timestamp: 1_690_000_000_000n,
    nBits: 117_440_512,
    height: 100,
    extensionRoot: new Uint8Array(32),
    autolykosSolution: {
      minerPk: GEN_PK,
      powOnetimePk: GEN_PK,
      nonce: new Uint8Array(8),
      powDistance,
    },
    votes: new Uint8Array(3),
    unparsedBytes: new Uint8Array(0),
  };
  return bytesToHex(serializeHeader(header, { format }));
}

function makeSimpleSantaTxEntry(headersHex: string[]): SantaTxEntry {
  const inputBox: ErgoBox = {
    value: 1_000_000_000n,
    ergoTreeBytes: hexToBytes('0008d3'),
    creationHeight: 1,
    tokens: [],
    registers: {},
    txId: new Uint8Array(32).fill(0x22),
    index: 0,
  };
  const tx: ErgoLikeTransaction = {
    inputs: [{
      boxId: computeBoxId(inputBox),
      spendingProof: { proofBytes: new Uint8Array(0), contextExtension: { values: new Map() } },
    }],
    dataInputs: [],
    outputCandidates: [{
      value: 1_000_000_000n,
      ergoTreeBytes: hexToBytes('0008d3'),
      creationHeight: 1,
      tokens: [],
      registers: {},
    }],
  };
  const bw = new ByteWriter();
  serializeSValue({ tag: 'SBox' }, { kind: 'Box', value: inputBox }, 1, bw);
  return {
    name: 'simple-truespend',
    tx_bytes_hex: bytesToHex(serializeTransaction(tx)),
    input_boxes_hex: [bytesToHex(bw.toBytes())],
    data_input_boxes_hex: [],
    headers_hex: headersHex,
    preHeader: {
      ...spend.preHeader,
      parentId: '00'.repeat(32),
      height: 101,
    },
    parameters: { ...spend.parameters, blockVersion: 4 },
    expected: { valid: true, cost: 12105, reason: null },
  };
}

function caughtError(fn: () => unknown): unknown {
  try { fn(); } catch (e) { return e; }
  return undefined;
}

describe('santaTxInputs node-to-sigma header projection (TxEngine.scala:132-135)', () => {
  it('accepts v1 d = 1 and wide v1 d = 2^255 node headers at cost 12105', () => {
    for (const d of [1n, 1n << 255n]) {
      const { tx, deps } = santaTxInputs(makeSimpleSantaTxEntry([makeV1HeaderHex(d, 'node')]));
      expect(validateStateful(tx, deps)).toBe(12105);
    }
  });

  it('accepts empty headers_hex by deriving GenesisParentId (32 zero bytes) at cost 12105', () => {
    const { tx, deps } = santaTxInputs(makeSimpleSantaTxEntry([]));
    expect(deps.stateContext.headers).toHaveLength(0);
    expect(deps.stateContext.preHeader.parentId).toEqual(new Uint8Array(32));
    expect(validateStateful(tx, deps)).toBe(12105);
  });

  it('rejects v1 d = 0 (both canonical 01 00 and non-canonical 00) with preheader-parent-id-mismatch', () => {
    for (const format of ['node', 'sigma'] as const) {
      const { tx, deps } = santaTxInputs(makeSimpleSantaTxEntry([makeV1HeaderHex(0n, format)]));
      const err = caughtError(() => validateStateful(tx, deps));
      expect(err).toBeInstanceOf(TxValidationError);
      expect((err as TxValidationError).code).toBe('preheader-parent-id-mismatch');
    }
  });

  it('normalizes non-canonical infinity padding before hashing and rejects invalid header point tags', () => {
    const infHeader: Header = {
      version: 1,
      id: new Uint8Array(32),
      parentId: new Uint8Array(32),
      adProofsRoot: new Uint8Array(32),
      stateRoot: new Uint8Array(33),
      transactionRoot: new Uint8Array(32),
      timestamp: 1_690_000_000_000n,
      nBits: 117_440_512,
      height: 100,
      extensionRoot: new Uint8Array(32),
      autolykosSolution: {
        minerPk: new Uint8Array(33),
        powOnetimePk: GEN_PK,
        nonce: new Uint8Array(8),
        powDistance: 1n,
      },
      votes: new Uint8Array(3),
      unparsedBytes: new Uint8Array(0),
    };
    const canonicalBytes = serializeHeader(infHeader, { format: 'node' });
    const pkOffset = serializeHeaderWithoutPow(infHeader).length;
    const paddedBytes = new Uint8Array(canonicalBytes);
    paddedBytes[pkOffset + 1] = 0xff;
    const canonicalParsed = parseNodeHeader(bytesToHex(canonicalBytes));
    const paddedParsed = parseNodeHeader(bytesToHex(paddedBytes));
    expect(paddedParsed.autolykosSolution.minerPk).toEqual(new Uint8Array(33));
    expect(paddedParsed.id).toEqual(canonicalParsed.id);

    const badTagBytes = new Uint8Array(canonicalBytes);
    badTagBytes[pkOffset] = 0x04;
    expect(() => parseNodeHeader(bytesToHex(badTagBytes))).toThrow(/invalid compressed point tag/);
  });
});

describe('context header linkage runs before storage-rent and soft-fork accept-unverified (ErgoTransaction.scala:133)', () => {
  function cloneDepsWithHeaders(
    base: StatefulDeps['stateContext'],
    blockVersion: number,
    height: number,
    headers: Header[],
    parentId: Uint8Array,
  ): StatefulDeps['stateContext'] {
    return {
      ...base,
      headers,
      preHeader: { ...base.preHeader, height, parentId },
      parameters: { ...base.parameters, blockVersion },
    };
  }

  function makeLinkedHeaders(): Header[] {
    const { deps } = santaTxInputs(spend);
    return deps.stateContext.headers.slice(0, 2).map((h) => ({
      ...h,
      id: new Uint8Array(h.id),
      parentId: new Uint8Array(h.parentId),
    }));
  }

  function flipFirstByte(bytes: Uint8Array): Uint8Array {
    const out = new Uint8Array(bytes);
    out[0] = (out[0]! ^ 0xff) & 0xff;
    return out;
  }

  it('rejects header-linkage faults before the storage-rent branch can accept', () => {
    // Expired box with sigmaProp(false) (00 08 d2): can only succeed via storage rent (cost 12150).
    const inputBox: ErgoBox = {
      value: 50_000_000n,
      ergoTreeBytes: hexToBytes('0008d2'),
      creationHeight: 100,
      tokens: [],
      registers: {},
      txId: new Uint8Array(32).fill(0x33),
      index: 0,
    };
    const extension: ContextExtension = {
      values: new Map([[127, { tpe: { tag: 'SShort' }, value: { kind: 'Short', value: 0 } }]]),
    };
    const tx: ErgoLikeTransaction = {
      inputs: [{
        boxId: computeBoxId(inputBox),
        spendingProof: { proofBytes: new Uint8Array(0), contextExtension: extension },
      }],
      dataInputs: [],
      outputCandidates: [{
        value: 50_000_000n,
        ergoTreeBytes: hexToBytes('0008d2'),
        creationHeight: 1_051_300,
        tokens: [],
        registers: {},
      }],
    };
    const { deps: baseDeps } = santaTxInputs(spend);
    const linked = makeLinkedHeaders();
    const validState = cloneDepsWithHeaders(baseDeps.stateContext, 4, 1_051_300, linked, linked[0]!.id);
    expect(validateStateful(tx, { inputBoxes: [inputBox], dataInputBoxes: [], stateContext: validState })).toBe(12150);

    const badParentState = cloneDepsWithHeaders(
      baseDeps.stateContext, 4, 1_051_300, linked, flipFirstByte(linked[0]!.id),
    );
    const parentErr = caughtError(() =>
      validateStateful(tx, { inputBoxes: [inputBox], dataInputBoxes: [], stateContext: badParentState }),
    );
    expect(parentErr).toBeInstanceOf(TxValidationError);
    expect((parentErr as TxValidationError).code).toBe('preheader-parent-id-mismatch');

    const brokenChain = [{ ...linked[0]!, parentId: flipFirstByte(linked[0]!.parentId) }, linked[1]!];
    const brokenChainState = cloneDepsWithHeaders(
      baseDeps.stateContext, 4, 1_051_300, brokenChain, brokenChain[0]!.id,
    );
    const chainErr = caughtError(() =>
      validateStateful(tx, { inputBoxes: [inputBox], dataInputBoxes: [], stateContext: brokenChainState }),
    );
    expect(chainErr).toBeInstanceOf(TxValidationError);
    expect((chainErr as TxValidationError).code).toBe('invalid-header-chain');
  });

  it('rejects header-linkage faults before checkSoftForkCondition accept-unverified can accept', () => {
    // v5 sized sigmaProp(false) (0d 02 08 d2) at blockVersion = 5 (activatedScriptVersion = 4):
    // can only succeed via checkSoftForkCondition === 'accept-unverified' (cost 12100).
    const inputBox: ErgoBox = {
      value: 1_000_000_000n,
      ergoTreeBytes: hexToBytes('0d0208d2'),
      creationHeight: 1,
      tokens: [],
      registers: {},
      txId: new Uint8Array(32).fill(0x44),
      index: 0,
    };
    const tx: ErgoLikeTransaction = {
      inputs: [{
        boxId: computeBoxId(inputBox),
        spendingProof: { proofBytes: new Uint8Array(0), contextExtension: { values: new Map() } },
      }],
      dataInputs: [],
      outputCandidates: [{
        value: 1_000_000_000n,
        ergoTreeBytes: hexToBytes('0008d3'),
        creationHeight: 1,
        tokens: [],
        registers: {},
      }],
    };
    const { deps: baseDeps } = santaTxInputs(spend);
    const linked = makeLinkedHeaders();
    const validState = cloneDepsWithHeaders(baseDeps.stateContext, 5, 1_051_200, linked, linked[0]!.id);
    expect(validateStateful(tx, { inputBoxes: [inputBox], dataInputBoxes: [], stateContext: validState })).toBe(12100);

    const badParentState = cloneDepsWithHeaders(
      baseDeps.stateContext, 5, 1_051_200, linked, flipFirstByte(linked[0]!.id),
    );
    const parentErr = caughtError(() =>
      validateStateful(tx, { inputBoxes: [inputBox], dataInputBoxes: [], stateContext: badParentState }),
    );
    expect(parentErr).toBeInstanceOf(TxValidationError);
    expect((parentErr as TxValidationError).code).toBe('preheader-parent-id-mismatch');

    const brokenChain = [{ ...linked[0]!, parentId: flipFirstByte(linked[0]!.parentId) }, linked[1]!];
    const brokenChainState = cloneDepsWithHeaders(
      baseDeps.stateContext, 5, 1_051_200, brokenChain, brokenChain[0]!.id,
    );
    const chainErr = caughtError(() =>
      validateStateful(tx, { inputBoxes: [inputBox], dataInputBoxes: [], stateContext: brokenChainState }),
    );
    expect(chainErr).toBeInstanceOf(TxValidationError);
    expect((chainErr as TxValidationError).code).toBe('invalid-header-chain');
  });
});
