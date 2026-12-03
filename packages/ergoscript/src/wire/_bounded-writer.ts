import { ByteWriter } from '@ergots/scorex'

/**
 * Output byte ceiling for `Global.serialize`, `SubstConstants`, and `SigmaPropBytes`
 * writers, mirroring JVM `sigma.util.MaxArrayLength`
 * (`methods.scala:2005`, `ErgoTreeSerializer.scala:339, 377`, `CSigmaProp.scala:21-30`,
 * `SigmaByteWriter.scala:625-639`).
 */
export const MAX_SERIALIZED_LENGTH = 100_000

export class WriterLimitError extends Error {
  public readonly code = 'writer-limit-exceeded'

  constructor(
    public readonly maxLength: number,
    public readonly attemptedLength: number,
  ) {
    super(`Writer output limit of ${maxLength} bytes is exceeded (attempted ${attemptedLength})`)
    this.name = 'WriterLimitError'
  }
}

/**
 * `ByteWriter` subclass that enforces a hard `maxLength` output byte ceiling
 * before appending bytes, matching JVM `SigmaByteWriter.maxLength`.
 */
export class BoundedByteWriter extends ByteWriter {
  constructor(public readonly maxLength: number = MAX_SERIALIZED_LENGTH) {
    super()
  }

  override writeU8(byte: number): void {
    if (this.length + 1 > this.maxLength) {
      throw new WriterLimitError(this.maxLength, this.length + 1)
    }
    super.writeU8(byte)
  }

  override writeBytes(bytes: Uint8Array): void {
    if (this.length + bytes.length > this.maxLength) {
      throw new WriterLimitError(this.maxLength, this.length + bytes.length)
    }
    super.writeBytes(bytes)
  }
}
