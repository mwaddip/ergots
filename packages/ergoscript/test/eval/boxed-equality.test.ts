import { describe, expect, it } from 'vitest'
import { ByteReader, parseHeader } from '@ergots/scorex'
import { collEquals, collOverArray, fromData } from '../../src/coll'
import { Env } from '../../src/eval/env'
import { evalExpr } from '../../src/eval/eval'
import { evaluateWith } from '../../src/eval/evaluate'
import { makeContext } from '../../src/eval/eval-context'
import { primitiveValueEqual } from '../../src/eval/bin-op/relation'
import { jvmTypeEquals } from '../../src/mir/jvm-types'
import type { Expr, SType, SValue } from '../../src/mir/types'
import { captureEvalError, hexToBytes, parseParsedTree } from '../_helpers'

const SAMPLE_HEADER_HEX =
  '02ac2101807f0000ca01ff0119db227f202201007f62000177a080005d440896d05d3f80dcff7f5e7f59007294c180808d0158d1ff6ba10000f901c7f0ef87dcfff17fffacb6ff7f7f1180d2ff7f1e24ffffe1ff937f807f0797b9ff6ebdae007e5c8c00b8403d3701557181c8df800001b6d5009e2201c6ff807d71808c00019780f087adb3fcdbc0b3441480887f80007f4b01cf7f013ff1ffff564a0000b9a54f00770e807f41ff88c00240000080c0250000000003bedaee069ff4829500b3c07c4d5fe6b3ea3d3bf76c5c28c1d4dcdb1bed0ade0c0000000000003105'

function evalVector(
  hex: string,
  value: boolean | number,
  cost: number,
  ext1?: { tpe: SType; value: SValue },
): void {
  const { tree, ctx } = vectorContext(hex, ext1)
  expect(evaluateWith(tree, ctx)).toEqual({
    kind: typeof value === 'boolean' ? 'Boolean' : 'Int',
    value,
  })
  expect(ctx.jitCost).toBe(cost)
}

function vectorContext(hex: string, ext1?: { tpe: SType; value: SValue }) {
  const ergoTreeBytes = hexToBytes(hex)
  const tree = parseParsedTree(ergoTreeBytes)
  const ctx = makeContext({
    treeVersion: tree.header.version,
    activatedScriptVersion: tree.header.version,
    constants: tree.constants,
    height: 0,
    extension: {
      values: {
        1: ext1 ?? { tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } },
      },
    },
    selfBox: {
      value: 1000000n, ergoTreeBytes, registers: {}, tokens: [],
      creationHeight: 0, txId: new Uint8Array(32), index: 0,
    },
    preHeader: {
      version: 4, parentId: new Uint8Array(32), timestamp: 3n,
      nBits: 0, height: 0, minerPk: new Uint8Array(33), votes: new Uint8Array(3),
    },
    lastBlockUtxoRootHash: {
      digest: new Uint8Array(33), treeFlags: 7, keyLength: 32, valueLengthOpt: null,
    },
  })
  return { tree, ctx }
}

describe('EQ.comparer_dispatch', () => {
  // SANTA EQ.comparer_dispatch.json, pair-long-item-left-accept#0, 889e518.
  it('pair long item left accept', () => {
    evalVector('0b1693950100860204020404860205020404860204020404', true, 75)
  })
  // SANTA EQ.comparer_dispatch.json, pair-long-item-right-accept#2, 889e518.
  it('pair long item right accept', () => {
    evalVector('0b1693860204020404950100860204020404860205020404', true, 75)
  })
  // SANTA EQ.comparer_dispatch.json, neq-pair-long-item-left-accept#3, 889e518.
  it('neq pair long item left accept', () => {
    evalVector('0b1694950100860204020404860205020404860204020404', false, 75)
  })
  // SANTA EQ.comparer_dispatch.json, pair-unequal-long-item-accept#4, 889e518.
  it('pair unequal long item accept', () => {
    evalVector('0b1693950100860204020404860205040404860204020404', false, 72)
  })
  // SANTA EQ.comparer_dispatch.json, pair-long-vs-byte-item-accept#5, 889e518.
  it('pair long vs byte item accept', () => {
    evalVector('0b1693950100860202010404860205020404860202010404', true, 75)
  })
  // SANTA EQ.comparer_dispatch.json, pair-int-vs-boolean-item-accept#6, 889e518.
  it('pair int vs boolean item accept', () => {
    evalVector('0b1693950100860201010404860204020404860201010404', false, 72)
  })
  // SANTA EQ.comparer_dispatch.json, option-long-content-left-accept#7, 889e518.
  it('option long content left accept', () => {
    evalVector('0b2593950100dc0c218301040402010400dc0c218301050502010400dc0c218301040402010400', true, 150)
  })
  // SANTA EQ.comparer_dispatch.json, bigint-left-long-right-accept#9, 889e518.
  it('bigint left long right accept', () => {
    evalVector('0b18938602060101040495010086020601010404860205020404', false, 74)
  })
  // SANTA EQ.comparer_dispatch.json, long-left-bigint-right-accept#11, 889e518.
  it('long left bigint right accept', () => {
    evalVector('0b18939501008602060101040486020502040486020601010404', false, 72)
  })
  // SANTA EQ.comparer_dispatch.json, groupelement-left-long-right-accept#12, 889e518.
  it('groupelement left long right accept', () => {
    evalVector('0b149386028204049501008602820404860205020404', false, 246)
  })
  // SANTA EQ.comparer_dispatch.json, header-left-long-right-accept#14, 889e518.
  it('header left long right accept', () => {
    const header = parseHeader(new ByteReader(hexToBytes(SAMPLE_HEADER_HEX)))
    evalVector('0b1a938602e4e3016804049501008602e4e301680404860205020404', false, 95, {
      tpe: { tag: 'SHeader' },
      value: { kind: 'Header', value: header },
    })
  })
  // SANTA EQ.comparer_dispatch.json, preheader-left-long-right-accept#17, 889e518.
  it('preheader left long right accept', () => {
    evalVector('0b1a938602db6503fe04049501008602db6503fe0404860205020404', false, 88)
  })
  // SANTA EQ.comparer_dispatch.json, avltree-left-long-right-accept#20, 889e518.
  it('avltree left long right accept', () => {
    evalVector('0b14938602a604049501008602a60404860205020404', false, 85)
  })
  // SANTA EQ.comparer_dispatch.json, option-left-long-right-accept#23, 889e518.
  it('option left long right accept', () => {
    evalVector('0b18938602e3010404049501008602e301040404860205020404', false, 78)
  })
  // SANTA EQ.comparer_dispatch.json, bare-string-operands-errored#26, 889e518.
  it('bare string operands errored', () => {
    const { tree, ctx } = vectorContext('0b0793660161660161')
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('unsupported-value-type')
  })
  // SANTA EQ.comparer_dispatch.json, string-pair-equal-accept#27, 889e518.
  it('string pair equal accept', () => {
    evalVector('0b0b934c660161024c66016102', true, 35)
  })
  // SANTA EQ.comparer_dispatch.json, string-pair-length-bail-accept#29, 889e518.
  it('string pair length bail accept', () => {
    evalVector('0b0c934c660161024c6602616202', false, 15)
  })
  // SANTA EQ.comparer_dispatch.json, context-operands-errored#32, 889e518.
  it('context operands errored', () => {
    const { tree, ctx } = vectorContext('0b0393fefe')
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('bin-op-kind-mismatch')
  })
  // SANTA EQ.comparer_dispatch.json, global-operands-errored#33, 889e518.
  it('global operands errored', () => {
    const { tree, ctx } = vectorContext('0b0393dddd')
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('bin-op-kind-mismatch')
  })
})

describe('Coll.eq_item_type', () => {
  // SANTA Coll.eq_item_type.json, pair-items-mismatch-false#0, 889e518.
  it('pair items mismatch false', () => {
    evalVector('0b0d93950100830058830059830058', false, 56)
  })
  // SANTA Coll.eq_item_type.json, nested-coll-mismatch-false#1, 889e518.
  it('nested coll mismatch false', () => {
    evalVector('0b0d93950100830010830011830010', false, 56)
  })
  // SANTA Coll.eq_item_type.json, primitive-items-mismatch-false#2, 889e518.
  it('primitive items mismatch false', () => {
    evalVector('0b0d93950100830004830005830004', false, 56)
  })
  // SANTA Coll.eq_item_type.json, filter-keeps-input-item-type-false#4, 889e518.
  it('filter keeps input item type false', () => {
    evalVector('0b1893b595010083010404028301050504d90101050100830004', false, 97)
  })
  // SANTA Coll.eq_item_type.json, pair-items-mismatch-neq-true#5, 889e518.
  it('pair items mismatch neq true', () => {
    evalVector('0b0d94950100830058830059830058', true, 56)
  })
  // SANTA Coll.eq_item_type.json, nested-coll-mismatch-neq-true#6, 889e518.
  it('nested coll mismatch neq true', () => {
    evalVector('0b0d94950100830010830011830010', true, 56)
  })
})

describe('EQ.cross_width_numeric', () => {
  // SANTA EQ.cross_width_numeric.json, eq_coll_with_cross_width_items-accept#5, 889e518.
  it('eq coll with cross width items accept', () => {
    evalVector('0b1393950100830104040283010505028301040402', false, 66)
  })
})

describe('Coll.indexOf_comparer_dispatch', () => {
  // SANTA Coll.indexOf_comparer_dispatch.json, long-item-int-arg-accept#0, 889e518.
  it('long item int arg accept', () => {
    evalVector('0b12dc0c1a830105050202950100050204020400', 0, 87)
  })
  // SANTA Coll.indexOf_comparer_dispatch.json, byte-item-long-arg-accept#2, 889e518.
  it('byte item long arg accept', () => {
    evalVector('0b10dc0c1a0e010102950100020105020400', 0, 67)
  })
  // SANTA Coll.indexOf_comparer_dispatch.json, box-item-long-arg-accept#3, 889e518.
  it('box item long arg accept', () => {
    evalVector('0b10dc0c1a830163a702950100a705020400', -1, 95)
  })
  // SANTA Coll.indexOf_comparer_dispatch.json, bigint-item-long-arg-accept#5, 889e518.
  it('bigint item long arg accept', () => {
    evalVector('0b14dc0c1a8301060601010295010006010105020400', -1, 89)
  })
  // SANTA Coll.indexOf_comparer_dispatch.json, groupelement-item-long-arg-accept#11, 889e518.
  it('groupelement item long arg accept', () => {
    evalVector('0b10dc0c1a83010782029501008205020400', -1, 261)
  })
  // SANTA Coll.indexOf_comparer_dispatch.json, option-item-long-arg-accept#16, 889e518.
  it('option item long arg accept', () => {
    evalVector('0b14dc0c1a830128e3010402950100e3010405020400', -1, 93)
  })
})

describe('Coll.prefix_cross_type_equality', () => {
  // SANTA Coll.prefix_cross_type_equality.json, startswith_short_recv_int_arg-accept#0, 889e518.
  it('startswith short recv int arg accept', () => {
    evalVector('0b18dc0c1f830203030203040195010083010303028301040402', true, 85)
  })
  // SANTA Coll.prefix_cross_type_equality.json, startswith_bigint_recv_long_arg-accept#2, 889e518.
  it('startswith bigint recv long arg accept', () => {
    evalVector('0b18dc0c1f830106060101019501008301060601018301050502', false, 80)
  })
  // SANTA Coll.prefix_cross_type_equality.json, startswith_nested_int_recv_long_arg-accept#4, 889e518.
  it('startswith nested int recv long arg accept', () => {
    evalVector('0b1fdc0c1f83011083010404020195010083011083010404028301118301050502', false, 120)
  })
  // SANTA Coll.prefix_cross_type_equality.json, startswith_option_long_recv_option_int_arg-accept#7, 889e518.
  it('startswith option long recv option int arg accept', () => {
    evalVector('0b20dc0c1f830129dc6a09dd0105020501950100830029830128dc6a09dd01040204', true, 108)
  })
  // SANTA Coll.prefix_cross_type_equality.json, eq_option_long_option_int-accept#14, 889e518.
  it('eq option long option int accept', () => {
    evalVector('0b1d93830129dc6a09dd01050205950100830029830128dc6a09dd01040204', false, 94)
  })
})

describe('Coll.prefix_suffix_runtime_item_type', () => {
  // SANTA Coll.prefix_suffix_runtime_item_type.json, startswith-left-lies-true#0, 889e518.
  it('startswith left lies true', () => {
    evalVector('0b1adc0c1f9501008302040402040483020505020504018301040402', true, 85)
  })
  // SANTA Coll.prefix_suffix_runtime_item_type.json, endswith-left-lies-true#1, 889e518.
  it('endswith left lies true', () => {
    evalVector('0b1adc0c209501008302040402040483020505020504018301040404', true, 85)
  })
  // SANTA Coll.prefix_suffix_runtime_item_type.json, startswith-arg-lies-true#2, 889e518.
  it('startswith arg lies true', () => {
    evalVector('0b18dc0c1f830204040204040195010083010404028301050502', true, 85)
  })
})

describe('Coll.specialisation_blind_ops', () => {
  // SANTA Coll.specialisation_blind_ops.json, indexof_indices_cross_width-accept#3, 889e518.
  it('indexof indices cross width accept', () => {
    evalVector('0b15dc0c1adb0c0e0e0301020302950100040205020400', 1, 96)
  })
  // SANTA Coll.specialisation_blind_ops.json, indexof_int_concrete_cross_width-accept#4, 889e518.
  it('indexof int concrete cross width accept', () => {
    evalVector('0b16dc0c1a83030404000402040402950100040205020400', 1, 100)
  })
})

describe('Coll.specialisation_prefix_suffix', () => {
  // SANTA Coll.specialisation_prefix_suffix.json, startswith_byte_constant_long_arg-errored#0, 889e518.
  it('startswith byte constant long arg errored', () => {
    const { tree, ctx } = vectorContext('0b16dc0c1f0e030102030195010083010202018301050502')
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('coll-class-cast')
  })
  // SANTA Coll.specialisation_prefix_suffix.json, startswith_byte_concrete_long_arg-accept#1, 889e518.
  it('startswith byte concrete long arg accept', () => {
    evalVector('0b1adc0c1f8303020201020202030195010083010202018301050502', true, 90)
  })
})

describe('Coll.equals pair-shape rules (CollsOverArrays.scala:142-154,162-176,276-288)', () => {
  // Measured on sigma-state 6.0.7 JVM runner (tree v3, activated 3):
  // X = Coll[(Int, Int)]((1, 2)) (PairOfCols),
  // Ylie = X.map(p => if (false) (1, 2) else (1L, 2)) (CollOverArray[Tuple2]),
  // K = Coll[Int](5).
  // equalsPairCollWithCollOverArray compares components via java.util.Objects.deepEquals
  // (Integer(1) != Long(1)), so PairOfCols vs lied CollOverArray[Tuple2] is false in
  // either direction, including inside tuples and nested under PairOfCols.zip.
  it('Coll(X).startsWith(Coll(Ylie)) is false@136', () => {
    evalVector('0b2adc0c1f83010c580c580102040183010c58ad0c58010204d9010158950100860204020404860205020404', false, 136)
  })
  it('Coll(X).endsWith(Coll(Ylie)) is false@136', () => {
    evalVector('0b2adc0c2083010c580c580102040183010c58ad0c58010204d9010158950100860204020404860205020404', false, 136)
  })
  it('Coll((X, 1)).startsWith(Coll((Ylie, 1))) is false@176', () => {
    evalVector('0b36dc0c1f83013c0c580486020c5801020404020183013c0c58048602ad0c58010204d90101589501008602040204048602050204040402', false, 176)
  })
  it('Coll(Ylie).startsWith(Coll(X)) is false@136', () => {
    evalVector('0b2adc0c1f83010c58ad0c58010204d90101589501008602040204048602050204040183010c580c58010204', false, 136)
  })
  it('Coll(Ylie).endsWith(Coll(X)) is false@136', () => {
    evalVector('0b2adc0c2083010c58ad0c58010204d90101589501008602040204048602050204040183010c580c58010204', false, 136)
  })
  it('Coll((Ylie, 1)).startsWith(Coll((X, 1))) is false@176', () => {
    evalVector('0b36dc0c1f83013c0c58048602ad0c58010204d901015895010086020402040486020502040404020183013c0c580486020c580102040402', false, 176)
  })
  it('Coll(X.zip(K)).startsWith(Coll(Ylie.zip(K))) is false@176', () => {
    evalVector('0b3adc0c1f83010c4c58dc0c1d0c580102040110010a0183010c4c58dc0c1dad0c58010204d90101589501008602040204048602050204040110010a', false, 176)
  })
  it('Coll(X.zip(K)).endsWith(Coll(Ylie.zip(K))) is false@176', () => {
    evalVector('0b3adc0c2083010c4c58dc0c1d0c580102040110010a0183010c4c58dc0c1dad0c58010204d90101589501008602040204048602050204040110010a', false, 176)
  })
  it('Coll(Ylie.zip(K)).startsWith(Coll(X.zip(K))) is false@176', () => {
    evalVector('0b3adc0c1f83010c4c58dc0c1dad0c58010204d90101589501008602040204048602050204040110010a0183010c4c58dc0c1d0c580102040110010a', false, 176)
  })
  it('Coll(Ylie.zip(K)).endsWith(Coll(X.zip(K))) is false@176', () => {
    evalVector('0b3adc0c2083010c4c58dc0c1dad0c58010204d90101589501008602040204048602050204040110010a0183010c4c58dc0c1d0c580102040110010a', false, 176)
  })

  // Controls (JVM sigma-state 6.0.7 agrees):
  it('control: array with array, lied tuple is true@192', () => {
    evalVector('0b35dc0c1f83010c58ad0c58010204d90101588602040204040183010c58ad0c58010204d9010158950100860204020404860205020404', true, 192)
  })
  it('control: pairs with honest array is true@121', () => {
    evalVector('0b21dc0c1f83010c580c580102040183010c58ad0c58010204d9010158860204020404', true, 121)
  })
  it('control: empty pairs with map over empty pairs is true@91', () => {
    evalVector('0b1ddc0c1f83010c580c58000183010c58ad0c5800d9010158860204020404', true, 91)
  })
  it('control: costed EQ(X, Ylie) is true@104', () => {
    evalVector('0b1f930c58010204ad0c58010204d9010158950100860204020404860205020404', true, 104)
  })
  it('control: Coll[AvlTree]().map(_.keyLength) == Coll[Int]() uses concrete EQ_COA_Int cost (54)', () => {
    // Source-derived from DataValueComparer.scala:221-225 & transformers.scala:40-48:
    // Coll[AvlTree]().map(_.keyLength) == Coll[Int]() at tree v0 resolves SAvlTree.keyLength (100:3)
    // to SInt via evalStaticExprType, so both sides have elem SInt and take the JVM bulk EQ_COA_Int
    // path: Const(5) + FuncValue(5) + MapCollection(20+1) + Const(5) + MatchType(1) + EQ_COA_Int(15+2) = 54.
    const { tree, ctx } = vectorContext('0093ad0c6400d9010164db640372011000')
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(54)
  })
  it('control: empty mapped collection with unresolved own-SAny item type uses right concrete cost', () => {
    // Caller-built PropertyCall outside the 199-pair catalog yields ergots'
    // own unresolved SAny. It passes the item-type check and picks the
    // concrete right operand's EQ_COA_Int cost (1 + 17 = 18; total 69).
    const expr: Expr = {
      tag: 'BinOp',
      op: { kind: 'Relation', op: 'Eq' },
      left: {
        tag: 'Map',
        input: { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SHeader' }, items: [] },
        mapper: {
          tag: 'FuncValue',
          args: [{ id: 1, tpe: { tag: 'SHeader' } }],
          body: {
            tag: 'PropertyCall',
            typeId: 104,
            methodId: 99,
            obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SHeader' } },
            explicitTypeArgs: {},
          },
        },
      },
      right: {
        tag: 'Const',
        tpe: { tag: 'SColl', elem: { tag: 'SInt' } },
        value: { kind: 'Coll', elem: { tag: 'SInt' }, items: [] },
      },
    }
    const ctx = makeContext({ treeVersion: 0, activatedScriptVersion: 0 })
    expect(evalExpr(expr, Env.empty(), ctx)).toEqual({ kind: 'Boolean', value: true })
    // ConcreteCollection(20) + FuncValue(5) + MapCollection(20+1=21) + Const(5) + MatchType(1) + EQ_COA_Int(15+2=17) = 69
    expect(ctx.jitCost).toBe(69)
  })
  it('rejects Coll[Box]().map(_.R4) before MapCollection cost because SBox.R4 returns unbound Option[T]', () => {
    // Source-derived from methods.scala:1270-1286 & Evaluation.scala:50,54-55:
    // SBox.R4 (99:13) has signature SBox => Option[T] with no explicit type args, so T stays
    // unbound and MapCollection.eval refuses stypeToRType(Option[T]) before charging MapCollection.
    const expr: Expr = {
      tag: 'Map',
      input: { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SBox' }, items: [] },
      mapper: {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SBox' } }],
        body: {
          tag: 'PropertyCall',
          typeId: 99,
          methodId: 13,
          obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SBox' } },
          explicitTypeArgs: {},
        },
      },
    }
    const ctx = makeContext({ treeVersion: 0, activatedScriptVersion: 0 })
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('unsupported-value-type')
    // ConcreteCollection(20) + FuncValue(5) = 25 (before MapCollection per-item cost).
    expect(ctx.jitCost).toBe(25)
  })
  it('collEquals rejects PairOfCols vs CollOverArray below tree v3 and accepts at v3+', () => {
    const pairTpe: SType = { tag: 'STuple', items: [{ tag: 'SInt' }, { tag: 'SInt' }] }
    const item: SValue = { kind: 'Tuple', items: [{ kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }] }
    const pc = fromData(pairTpe, [item])
    const coa = collOverArray(pairTpe, [item])
    const sameItem = (x: typeof pc, y: typeof pc) => jvmTypeEquals(x.elem, y.elem) !== false
    expect(collEquals(pc, coa, (a, b) => primitiveValueEqual(a, b, 2), sameItem, 2)).toBe(false)
    expect(collEquals(coa, pc, (a, b) => primitiveValueEqual(a, b, 2), sameItem, 2)).toBe(false)
    expect(collEquals(pc, coa, (a, b) => primitiveValueEqual(a, b, 3), sameItem, 3)).toBe(true)
    expect(collEquals(coa, pc, (a, b) => primitiveValueEqual(a, b, 3), sameItem, 3)).toBe(true)
  })
})
