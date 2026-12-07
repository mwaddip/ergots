/**
 * Binary NiPoPoW proof codec (Ergo v6.0.8, NipopowProof.scala:197-234).
 * The wire starts with unsigned VLQ m, k and prefix count. Each prefix item,
 * the suffix head, and each suffix-tail header carry a VLQ byte length.
 * The suffix tail has its own VLQ count. A single continuous byte ends the proof.
 */

import { ByteReader, ByteWriter, ReaderError, readVlqU32 } from '@ergots/scorex';
import { parsePoPowHeader, serializePoPowHeader, type PoPowHeader } from './popow-header.ts';
import { serializeHeader, type Header } from '@ergots/scorex';
import { parseProofHeader } from './header.ts';
import { ProofParseError } from './errors.ts';
import { writeVlqU32 } from './vlq-write.ts';

export interface NipopowProof {
  m: number;
  k: number;
  prefix: PoPowHeader[];
  suffixHead: PoPowHeader;
  suffixTail: Header[];
  /** Wire values 0 and 1 map to false and true (Ergo v6.0.8, NipopowProof.scala:215,233). */
  continuous: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const MAX_PROOF_BYTES = 2_000_000;
/** Package-local upper bound on prefix and suffix-tail element counts. */
const MAX_ELEMENTS = 20_000;
/** JVM PoPowParams.isValid signed Int.MaxValue cap for m, k, and m + k. */
const I32_MAX = 0x7fffffff;


// ─────────────────────────────────────────────────────────────────────────────
// Parse
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parse a length-bounded NiPoPoW proof (Ergo v6.0.8, NipopowProof.scala:218-234).
 * Header points are decoded before proof verification.
 * @throws ProofParseError on malformed input.
 */
export function parseProof(bytes: Uint8Array): NipopowProof {
  if (bytes.length === 0) {
    throw new ProofParseError('empty proof bytes', 'empty-proof');
  }
  if (bytes.length > MAX_PROOF_BYTES) {
    throw new ProofParseError(`proof bytes too large: ${bytes.length}`, 'oversized');
  }

  const r = new ByteReader(bytes);

  try {
    // m: VLQ u32 (plain unsigned). Enforces JVM PoPowParams.isValid
    // (PoPowParams.scala:23-24) eagerly at parse time; the node parses any Int
    // (NipopowProof.scala:219-220) and checks in isValid (NipopowProof.scala:75).
    const m = readVlqU32(r, 'm');
    if (m === 0 || m > I32_MAX) {
      throw new ProofParseError(`m must be in [1, ${I32_MAX}], got ${m}`, 'invalid-m');
    }

    // k: VLQ u32 (plain unsigned). Same eager check for PoPowParams.isValid
    // (PoPowParams.scala:23-24): k in [1, Int.MaxValue] and m + k <= Int.MaxValue.
    const k = readVlqU32(r, 'k');
    if (k === 0 || k > I32_MAX) {
      throw new ProofParseError(`k must be in [1, ${I32_MAX}], got ${k}`, 'invalid-k');
    }
    if (m + k > I32_MAX) {
      throw new ProofParseError(`m + k must be <= ${I32_MAX}, got ${m + k}`, 'invalid-mk');
    }

    // prefix_length: VLQ u32
    const prefixLen = readVlqU32(r, 'prefix_length');
    if (prefixLen > MAX_ELEMENTS) {
      throw new ProofParseError(`prefix_length ${prefixLen} exceeds sanity limit`, 'oversized');
    }
    // An empty prefix is accepted at parse time (NipopowProof.scala:221-225).

    // Parse prefix entries: each preceded by a VLQ u32 size prefix bounding the element.
    const prefix: PoPowHeader[] = [];
    for (let i = 0; i < prefixLen; i++) {
      // size: VLQ u32 (byte count of the following PoPowHeader)
      const sz = readVlqU32(r, `prefix[${i}].size`);
      let elemBytes: Uint8Array;
      try {
        elemBytes = r.readBytes(sz);
      } catch {
        throw new ProofParseError(`prefix[${i}]: declared size ${sz} but input truncated`, 'truncated');
      }
      const subR = new ByteReader(elemBytes);
      let popowHeader: PoPowHeader;
      try {
        popowHeader = parsePoPowHeader(subR);
      } catch (e) {
        if (e instanceof ProofParseError) throw e;
        if (e instanceof ReaderError) throw new ProofParseError(`prefix[${i}]: ${e.message}`, e.code);
        throw new ProofParseError(`prefix[${i}]: ${String(e)}`, 'truncated');
      }
      if (!subR.isExhausted) {
        throw new ProofParseError(
          `prefix[${i}]: declared size ${sz} but ${subR.remaining} bytes unused`,
          'oversized',
        );
      }
      prefix.push(popowHeader);
    }

    // suffix_head_size: VLQ u32 bounding the suffix_head element
    const shSz = readVlqU32(r, 'suffix_head.size');
    let shBytes: Uint8Array;
    try {
      shBytes = r.readBytes(shSz);
    } catch {
      throw new ProofParseError(`suffix_head: declared size ${shSz} but input truncated`, 'truncated');
    }
    const shSubR = new ByteReader(shBytes);
    let suffixHead: PoPowHeader;
    try {
      suffixHead = parsePoPowHeader(shSubR);
    } catch (e) {
      if (e instanceof ProofParseError) throw e;
      if (e instanceof ReaderError) throw new ProofParseError(`suffix_head: ${e.message}`, e.code);
      throw new ProofParseError(`suffix_head: ${String(e)}`, 'truncated');
    }
    if (!shSubR.isExhausted) {
      throw new ProofParseError(
        `suffix_head: declared size ${shSz} but ${shSubR.remaining} bytes unused`,
        'oversized',
      );
    }

    // The suffix tail has an explicit VLQ element count.
    const tailLen = readVlqU32(r, 'suffix_tail_length');
    if (tailLen > MAX_ELEMENTS) {
      throw new ProofParseError(`suffix_tail_length ${tailLen} exceeds sanity limit`, 'oversized');
    }

    // Parse suffix_tail entries: each preceded by a VLQ u32 size prefix bounding the element.
    const suffixTail: Header[] = [];
    for (let i = 0; i < tailLen; i++) {
      // size: VLQ u32 (byte count of the following Header)
      const stSz = readVlqU32(r, `suffix_tail[${i}].size`);
      let stBytes: Uint8Array;
      try {
        stBytes = r.readBytes(stSz);
      } catch {
        throw new ProofParseError(`suffix_tail[${i}]: declared size ${stSz} but input truncated`, 'truncated');
      }
      const stSubR = new ByteReader(stBytes);
      let tailHeader: Header;
      try {
        tailHeader = parseProofHeader(stSubR);
      } catch (e) {
        if (e instanceof ProofParseError) throw e;
        if (e instanceof ReaderError) throw new ProofParseError(`suffix_tail[${i}]: ${e.message}`, e.code);
        throw new ProofParseError(`suffix_tail[${i}]: ${String(e)}`, 'truncated');
      }
      if (!stSubR.isExhausted) {
        throw new ProofParseError(
          `suffix_tail[${i}]: declared size ${stSz} but ${stSubR.remaining} bytes unused`,
          'oversized',
        );
      }
      suffixTail.push(tailHeader);
    }

    // The proof ends with a required continuous byte.
    let continuousByte: number;
    try {
      continuousByte = r.readU8();
    } catch {
      throw new ProofParseError('continuous byte: truncated', 'truncated');
    }
    // The parser accepts the two wire values emitted by the node serializer.
    let continuous: boolean;
    if (continuousByte === 0) {
      continuous = false;
    } else if (continuousByte === 1) {
      continuous = true;
    } else {
      throw new ProofParseError(
        `continuous byte: expected 0 or 1, got ${continuousByte}`,
        'invalid-continuous-byte',
      );
    }

    if (!r.isExhausted) {
      throw new ProofParseError(
        `proof: ${r.remaining} trailing bytes after end of continuous byte`,
        'trailing-bytes',
      );
    }

    return { m, k, prefix, suffixHead, suffixTail, continuous };
  } catch (e) {
    if (e instanceof ProofParseError) throw e;
    if (e instanceof ReaderError) throw new ProofParseError(e.message, e.code);
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Serialize
// ─────────────────────────────────────────────────────────────────────────────

/** Serialize a proof in the node's wire layout (Ergo v6.0.8, NipopowProof.scala:197-215). */
export function serializeProof(p: NipopowProof): Uint8Array {
  const w = new ByteWriter();

  // m: VLQ u32
  writeVlqU32(w, p.m);

  // k: VLQ u32
  writeVlqU32(w, p.k);

  // prefix_length: VLQ u32
  writeVlqU32(w, p.prefix.length);

  // prefix entries: each preceded by VLQ u32 size prefix
  for (const ph of p.prefix) {
    const phBytes = serializePoPowHeader(ph);
    writeVlqU32(w, phBytes.length);
    w.writeBytes(phBytes);
  }

  // suffix_head: preceded by VLQ u32 size prefix
  const shBytes = serializePoPowHeader(p.suffixHead);
  writeVlqU32(w, shBytes.length);
  w.writeBytes(shBytes);

  // suffix_tail_length: VLQ u32
  writeVlqU32(w, p.suffixTail.length);

  // suffix_tail entries: each preceded by VLQ u32 size prefix (ergo-core node wire basis)
  for (const h of p.suffixTail) {
    const hBytes = serializeHeader(h, { format: 'node' });
    writeVlqU32(w, hBytes.length);
    w.writeBytes(hBytes);
  }

  // Continuous flag (0 or 1).
  w.writeU8(p.continuous ? 1 : 0);

  return w.toBytes();
}
