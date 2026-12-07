/**
 * PoPowHeader codec (Ergo v6.0.8, PoPowHeader.scala:148-166).
 * The wire carries a length-prefixed header, an interlink count followed
 * by 32-byte IDs, and a length-prefixed BatchMerkleProof.
 */

import { ByteReader, ByteWriter, ReaderError, readVlqU32, serializeHeader, type Header } from '@ergots/scorex';
import { parseBatchMerkleProof, serializeBatchMerkleProof, type BatchMerkleProof } from './merkle.ts';
import { ProofParseError } from './errors.ts';
import { parseProofHeader } from './header.ts';
import { writeVlqU32 } from './vlq-write.ts';

export interface PoPowHeader {
  header: Header;
  interlinks: Uint8Array[];      // each 32 bytes (BlockId); interlinks[0] is genesis_id
  interlinksProof: BatchMerkleProof;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

const BLOCK_ID_LEN = 32;
const MAX_HEADER_BYTES = 10_000;
// Extension interlink packing encodes first-position indices in a single byte
// (0..255), so a PoPowHeader can legitimately carry up to 256 interlinks.
const MAX_INTERLINKS = 256;
const MAX_PROOF_BYTES = 1_000_000;


// ─────────────────────────────────────────────────────────────────────────────
// Parse
// ─────────────────────────────────────────────────────────────────────────────

/** Parse a length-prefixed header and its interlinks (Ergo v6.0.8, PoPowHeader.scala:159-166). */
export function parsePoPowHeader(reader: ByteReader): PoPowHeader {
  try {
    // VLQ u32: header byte length
    const headerSize = readVlqU32(reader, 'header_size');
    if (headerSize > MAX_HEADER_BYTES) {
      throw new ProofParseError(`header_size ${headerSize} exceeds sanity limit`, 'oversized');
    }
    // Read exactly headerSize bytes, then parse from a sub-reader
    let headerBytes: Uint8Array;
    try {
      headerBytes = reader.readBytes(headerSize);
    } catch {
      throw new ProofParseError('header bytes: truncated', 'truncated');
    }
    const headerReader = new ByteReader(headerBytes);
    const header = parseProofHeader(headerReader);
    if (!headerReader.isExhausted) {
      throw new ProofParseError(
        `popow_header: ${headerReader.remaining} trailing bytes in header subreader`,
        'trailing-bytes',
      );
    }

    // VLQ u32: interlinks count
    const interlinksCount = readVlqU32(reader, 'interlinks_count');
    if (interlinksCount > MAX_INTERLINKS) {
      throw new ProofParseError(`interlinks_count ${interlinksCount} exceeds sanity limit`, 'oversized');
    }
    // Require at least one interlink to carry the genesis ID.
    if (interlinksCount === 0) {
      throw new ProofParseError('interlinks must be non-empty', 'invalid-interlinks-empty');
    }
    const interlinks: Uint8Array[] = [];
    for (let i = 0; i < interlinksCount; i++) {
      try {
        interlinks.push(reader.readBytes(BLOCK_ID_LEN).slice());
      } catch {
        throw new ProofParseError(`interlink[${i}]: truncated`, 'truncated');
      }
    }

    // VLQ u32: proof byte length
    const proofSize = readVlqU32(reader, 'proof_size');
    if (proofSize > MAX_PROOF_BYTES) {
      throw new ProofParseError(`proof_size ${proofSize} exceeds sanity limit`, 'oversized');
    }
    let proofBytes: Uint8Array;
    try {
      proofBytes = reader.readBytes(proofSize);
    } catch {
      throw new ProofParseError('proof bytes: truncated', 'truncated');
    }
    const proofReader = new ByteReader(proofBytes);
    const interlinksProof = parseBatchMerkleProof(proofReader);
    if (!proofReader.isExhausted) {
      throw new ProofParseError(
        `popow_header: ${proofReader.remaining} trailing bytes in proof subreader`,
        'trailing-bytes',
      );
    }

    return { header, interlinks, interlinksProof };
  } catch (e) {
    if (e instanceof ProofParseError) throw e;
    if (e instanceof ReaderError) throw new ProofParseError(e.message, e.code);
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Serialize
// ─────────────────────────────────────────────────────────────────────────────

/** Serialize a PoPowHeader in the node's wire layout (Ergo v6.0.8, PoPowHeader.scala:148-156). */
export function serializePoPowHeader(p: PoPowHeader): Uint8Array {
  const w = new ByteWriter();

  // Header: VLQ size prefix + serialized bytes (ergo-core node wire basis)
  const headerBytes = serializeHeader(p.header, { format: 'node' });
  writeVlqU32(w, headerBytes.length);
  w.writeBytes(headerBytes);

  // Interlinks: VLQ count + 32-byte each
  writeVlqU32(w, p.interlinks.length);
  for (const link of p.interlinks) {
    if (link.length !== BLOCK_ID_LEN) {
      throw new Error(`interlink: expected ${BLOCK_ID_LEN} bytes, got ${link.length}`);
    }
    w.writeBytes(link);
  }

  // Proof: VLQ size prefix + serialized bytes
  const proofBytes = serializeBatchMerkleProof(p.interlinksProof);
  writeVlqU32(w, proofBytes.length);
  w.writeBytes(proofBytes);

  return w.toBytes();
}
