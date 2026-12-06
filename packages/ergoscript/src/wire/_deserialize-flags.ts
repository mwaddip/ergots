import type { ByteReader } from '@ergots/scorex'
import type { ParsedErgoTree } from '../mir/types'

export const readerHasDeserialize = new WeakMap<ByteReader, boolean>()
export const parsedHasDeserialize = new WeakMap<ParsedErgoTree, boolean>()
