import type { ByteReader, ByteWriter } from '@ergots/scorex';
import type { DataInput } from '../types';

export function parseDataInput(r: ByteReader): DataInput {
  return { boxId: new Uint8Array(r.readBytes(32)) };
}

export function serializeDataInput(di: DataInput, w: ByteWriter): void {
  if (di.boxId.length !== 32) {
    throw new RangeError(`serializeDataInput: boxId must be 32 bytes, got ${di.boxId.length}`);
  }
  w.writeBytes(di.boxId); // 32 bytes, no length prefix
}
