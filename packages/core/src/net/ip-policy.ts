/** IPs the application may connect to on a caller's behalf: public internet only. Parsers are strict (canonical text only) so no ambiguous spelling reaches a socket. */

/** Strict dotted decimal: four parts 0-255, no leading zeros, nothing else. */
export function parseIPv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

/** Sixteen bytes of an IPv6 address (with an optional dotted IPv4 tail), or null. A zone id (`%eth0`) is refused. */
export function parseIPv6(text: string): number[] | null {
  if (!text || text.includes('%') || !/^[0-9a-fA-F:.]+$/.test(text)) return null;
  let head = text;
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  if (text.slice(lastColon + 1).includes('.')) {
    const v4 = parseIPv4(text.slice(lastColon + 1));
    if (!v4) return null;
    tail = v4;
    head = text.slice(0, lastColon + 1);
    if (head.endsWith(':') && !head.endsWith('::')) head = head.slice(0, -1);
  }
  const doubles = head.split('::');
  if (doubles.length > 2) return null;
  const groupsOf = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };
  const left = groupsOf(doubles[0]!);
  const right = doubles.length === 2 ? groupsOf(doubles[1]!) : [];
  if (!left || !right) return null;
  const tailGroups = tail.length ? 2 : 0;
  const present = left.length + right.length + tailGroups;
  let groups: number[];
  if (doubles.length === 2) {
    if (present > 7) return null;
    groups = [...left, ...new Array(8 - present).fill(0), ...right];
  } else {
    if (present !== 8) return null;
    groups = left;
  }
  const bytes = groups.flatMap((group) => [group >> 8, group & 0xff]);
  return [...bytes, ...tail];
}

const inV4 = (bytes: number[], base: number[], bits: number): boolean => {
  for (let i = 0; i < 4; i++) {
    const take = Math.max(0, Math.min(8, bits - i * 8));
    if (!take) return true;
    const mask = (0xff << (8 - take)) & 0xff;
    if ((bytes[i]! & mask) !== (base[i]! & mask)) return false;
  }
  return true;
};

/** IPv4 ranges that are not the public internet (RFC 6890 and friends). */
const V4_BLOCKED: Array<[number[], number, string]> = [
  [[0, 0, 0, 0], 8, 'this_network'],
  [[10, 0, 0, 0], 8, 'private'],
  [[100, 64, 0, 0], 10, 'carrier_grade_nat'],
  [[127, 0, 0, 0], 8, 'loopback'],
  [[169, 254, 0, 0], 16, 'link_local'],
  [[172, 16, 0, 0], 12, 'private'],
  [[192, 0, 0, 0], 24, 'protocol_assignments'],
  [[192, 0, 2, 0], 24, 'documentation'],
  [[192, 88, 99, 0], 24, 'relay'],
  [[192, 168, 0, 0], 16, 'private'],
  [[198, 18, 0, 0], 15, 'benchmarking'],
  [[198, 51, 100, 0], 24, 'documentation'],
  [[203, 0, 113, 0], 24, 'documentation'],
  [[224, 0, 0, 0], 4, 'multicast'],
  [[240, 0, 0, 0], 4, 'reserved'],
];

function v4BlockReason(bytes: number[]): string | null {
  for (const [base, bits, reason] of V4_BLOCKED) if (inV4(bytes, base, bits)) return reason;
  return null;
}

const startsWith = (bytes: number[], prefix: number[], bits: number): boolean => {
  for (let i = 0; i * 8 < bits; i++) {
    const take = Math.min(8, bits - i * 8);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((bytes[i]! & mask) !== ((prefix[i] ?? 0) & mask)) return false;
  }
  return true;
};

/** IPv6 ranges that are not the public internet, or that carry an IPv4 address inside. */
const V6_BLOCKED: Array<[number[], number, string]> = [
  // ::/96 holds `::`, `::1` and the deprecated IPv4-compatible `::a.b.c.d`
  [[], 96, 'ipv4_compatible'],
  [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96, 'ipv4_mapped'],
  [[0x00, 0x64, 0xff, 0x9b], 32, 'nat64'],
  [[0x01, 0x00], 64, 'discard'],
  [[0x20, 0x01, 0x00, 0x00], 32, 'teredo'],
  [[0x20, 0x01, 0x0d, 0xb8], 32, 'documentation'],
  [[0x20, 0x02], 16, '6to4'],
  [[0xfc], 7, 'unique_local'],
  [[0xfe, 0x80], 10, 'link_local'],
  [[0xfe, 0xc0], 10, 'site_local'],
  [[0xff], 8, 'multicast'],
];

function v6BlockReason(bytes: number[]): string | null {
  if (bytes.every((byte) => byte === 0)) return 'unspecified';
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return 'loopback';
  for (const [prefix, bits, reason] of V6_BLOCKED) if (startsWith(bytes, prefix, bits)) return reason;
  if ((bytes[0]! & 0xe0) !== 0x20) return 'reserved';
  return null;
}

/** Why the address may not be connected to (`loopback`, `private`, ... or `invalid`), or `null` for a public unicast address. */
export function addressBlockReason(ip: string): string | null {
  const v4 = parseIPv4(ip);
  if (v4) return v4BlockReason(v4);
  const v6 = parseIPv6(ip);
  if (v6) return v6BlockReason(v6);
  return 'invalid';
}

/** Whether the address is the machine itself (127/8, ::1): what an explicit local development may call. */
export function isLoopbackAddress(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4) return v4[0] === 127;
  const v6 = parseIPv6(ip);
  if (!v6) return false;
  if (v6.slice(0, 15).every((byte) => byte === 0) && v6[15] === 1) return true;
  // ::ffff:127.x.y.z
  return startsWith(v6, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96) && v6[12] === 127;
}

/** 4, 6, or 0 for text that is not an address under these strict rules. */
export function addressFamily(ip: string): 0 | 4 | 6 {
  if (parseIPv4(ip)) return 4;
  if (parseIPv6(ip)) return 6;
  return 0;
}
