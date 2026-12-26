import assert from 'node:assert/strict';

// Read both ZIP directories independently of the writer. Keep the CRC reference
// bit-by-bit instead of sharing the implementation's lookup table.
export function checksum(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return (value ^ 0xffffffff) >>> 0;
}
export async function unpackStored(blob) {
  const bytes = Buffer.from(await blob.arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50, 'end-of-central-directory signature');
  assert.equal(bytes.readUInt16LE(end + 4), 0, 'single disk');
  assert.equal(bytes.readUInt16LE(end + 6), 0);
  assert.equal(bytes.readUInt16LE(end + 20), 0, 'no archive comment');
  const count = bytes.readUInt16LE(end + 10), directoryStart = bytes.readUInt32LE(end + 16);
  assert.equal(bytes.readUInt16LE(end + 8), count);
  assert.equal(directoryStart + bytes.readUInt32LE(end + 12), end);
  const files = new Map(); let cursor = directoryStart;
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50, 'central directory signature');
    assert.equal(bytes.readUInt16LE(cursor + 8), 0x800, 'UTF-8 filenames, no encryption or descriptor');
    assert.equal(bytes.readUInt16LE(cursor + 10), 0, 'stored compression');
    const crc = bytes.readUInt32LE(cursor + 16), size = bytes.readUInt32LE(cursor + 20);
    assert.equal(bytes.readUInt32LE(cursor + 24), size);
    const nameSize = bytes.readUInt16LE(cursor + 28), extraSize = bytes.readUInt16LE(cursor + 30), commentSize = bytes.readUInt16LE(cursor + 32);
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameSize), name = nameBytes.toString('utf8');
    assert.equal(files.has(name), false, 'no duplicate archive names');
    const local = bytes.readUInt32LE(cursor + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50, 'local file signature');
    assert.equal(bytes.readUInt16LE(local + 6), 0x800);
    assert.equal(bytes.readUInt16LE(local + 8), 0);
    assert.equal(bytes.readUInt32LE(local + 14), crc);
    assert.equal(bytes.readUInt32LE(local + 18), size);
    assert.equal(bytes.readUInt32LE(local + 22), size);
    assert.equal(bytes.readUInt16LE(local + 26), nameSize);
    assert.deepEqual(bytes.subarray(local + 30, local + 30 + nameSize), nameBytes);
    const dataStart = local + 30 + nameSize + bytes.readUInt16LE(local + 28);
    assert.ok(dataStart + size <= directoryStart, 'file data ends before central directory');
    const data = bytes.subarray(dataStart, dataStart + size);
    assert.equal(checksum(data), crc, `valid CRC for ${name}`);
    files.set(name, data);
    cursor += 46 + nameSize + extraSize + commentSize;
  }
  assert.equal(cursor, end, 'central directory has no stray bytes');
  return files;
}
