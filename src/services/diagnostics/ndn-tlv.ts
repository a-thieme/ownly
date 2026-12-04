/**
 * Minimal read-only TLV decoding for diagnostics.
 *
 * Decodes the persisted SVS ALO instance state (ndnd svs_ps.InstanceState)
 * and formats NDN names the same way as ndnd's enc.Name.String().
 * Wide integers are returned as decimal strings to avoid precision loss.
 */

type Tlv = { type: number; value: Uint8Array };

function readVar(buf: Uint8Array, off: number): [bigint, number] {
  const first = buf[off];
  if (first === undefined) {
    throw new Error('TLV truncated');
  }
  if (first < 253) {
    return [BigInt(first), off + 1];
  }
  const len = first === 253 ? 2 : first === 254 ? 4 : 8;
  if (off + 1 + len > buf.length) {
    throw new Error('TLV truncated');
  }
  let v = 0n;
  for (let i = 0; i < len; i++) {
    v = (v << 8n) | BigInt(buf[off + 1 + i]);
  }
  return [v, off + 1 + len];
}

export function readTlvs(buf: Uint8Array): Tlv[] {
  const out: Tlv[] = [];
  let off = 0;
  while (off < buf.length) {
    const [type, o1] = readVar(buf, off);
    const [len, o2] = readVar(buf, o1);
    const end = o2 + Number(len);
    if (end > buf.length) {
      throw new Error('TLV value exceeds buffer');
    }
    out.push({ type: Number(type), value: buf.subarray(o2, end) });
    off = end;
  }
  return out;
}

/** Big-endian NonNegativeInteger as a decimal string. */
export function natToDecimal(val: Uint8Array): string {
  let v = 0n;
  for (const b of val) {
    v = (v << 8n) | BigInt(b);
  }
  return v.toString(10);
}

export function toHex(buf: Uint8Array): string {
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

const DEC_TYPES: Record<number, string> = { 50: 'seg', 52: 'off', 54: 'v', 56: 't', 58: 'seq' };
const HEX_TYPES: Record<number, string> = { 1: 'sha256digest', 2: 'params-sha256' };

function isLegalText(b: number): boolean {
  return (
    (b >= 0x41 && b <= 0x5a) ||
    (b >= 0x61 && b <= 0x7a) ||
    (b >= 0x30 && b <= 0x39) ||
    b === 0x2d ||
    b === 0x5f ||
    b === 0x2e ||
    b === 0x7e
  );
}

function componentToString(c: Tlv): string {
  if (DEC_TYPES[c.type]) {
    return `${DEC_TYPES[c.type]}=${natToDecimal(c.value)}`;
  }
  if (HEX_TYPES[c.type]) {
    return `${HEX_TYPES[c.type]}=${toHex(c.value)}`;
  }
  let s = c.type === 8 ? '' : `${c.type}=`;
  for (const b of c.value) {
    if (isLegalText(b)) {
      s += String.fromCharCode(b);
    } else {
      s += '%' + b.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return s;
}

/** Format the value of a Name TLV (0x07) like ndnd's Name.String(). */
export function nameValueToUri(value: Uint8Array): string {
  const comps = readTlvs(value);
  let s = '';
  comps.forEach((c, i) => {
    const cs = componentToString(c);
    s += '/' + cs;
    if (i === comps.length - 1 && cs.length === 0) {
      s += '/';
    }
  });
  return s || '/';
}

export type DecodedSvsState = {
  /** ALO instance name (this node) */
  name: string | null;
  /** Hex of the Name TLV value for exact joins */
  name_tlv_hex: string | null;
  bootstrap_time: string | null;
  state_vector: {
    publisher: string;
    publisher_tlv_hex: string;
    seq_entries: { bootstrap_time: string | null; seq_no: string | null }[];
  }[];
};

/**
 * Decode ndnd svs_ps.InstanceState:
 *   Name 0x07, BootstrapTime 0xd4, StateVector 0xc9 { Entry 0xca { Name 0x07, SeqNoEntry 0xd2 { 0xd4, 0xd6 } } }
 */
export function decodeSvsInstanceState(wire: Uint8Array): DecodedSvsState {
  const out: DecodedSvsState = { name: null, name_tlv_hex: null, bootstrap_time: null, state_vector: [] };
  for (const t of readTlvs(wire)) {
    if (t.type === 0x07) {
      out.name = nameValueToUri(t.value);
      out.name_tlv_hex = toHex(t.value);
    } else if (t.type === 0xd4) {
      out.bootstrap_time = natToDecimal(t.value);
    } else if (t.type === 0xc9) {
      for (const entry of readTlvs(t.value)) {
        if (entry.type !== 0xca) {
          continue;
        }
        let publisher = '';
        let publisherHex = '';
        const seqEntries: { bootstrap_time: string | null; seq_no: string | null }[] = [];
        for (const f of readTlvs(entry.value)) {
          if (f.type === 0x07) {
            publisher = nameValueToUri(f.value);
            publisherHex = toHex(f.value);
          } else if (f.type === 0xd2) {
            const se: { bootstrap_time: string | null; seq_no: string | null } = {
              bootstrap_time: null,
              seq_no: null,
            };
            for (const g of readTlvs(f.value)) {
              if (g.type === 0xd4) {
                se.bootstrap_time = natToDecimal(g.value);
              } else if (g.type === 0xd6) {
                se.seq_no = natToDecimal(g.value);
              }
            }
            seqEntries.push(se);
          }
        }
        out.state_vector.push({ publisher, publisher_tlv_hex: publisherHex, seq_entries: seqEntries });
      }
    }
  }
  return out;
}
