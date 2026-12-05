"use strict";

// Private scratch format: a length-prefixed JSON column directory, followed by
// byte-shuffled little-endian doubles and a JSON template. A numeric zero in
// the template consumes the next value for that property name (or array index).
// Keeping the template preserves optional fields, nulls, array lengths and key order.
function encodeDetectionPage(page) {
  const columns = new Map();
  const template = JSON.stringify(page, (key, value) => {
    if (typeof value !== "number") return value;
    if (!Number.isFinite(value)) return null; // Matches the JSON spool.
    let column = columns.get(key);
    if (!column) {
      column = [];
      columns.set(key, column);
    }
    column.push(value === 0 ? 0 : value);
    return 0;
  });

  const lengths = Array.from(columns, ([key, values]) => [key, values.length]);
  const directory = Buffer.from(JSON.stringify(lengths));
  let size = 4 + directory.length + Buffer.byteLength(template);
  for (const values of columns.values()) size += 8 * values.length;
  const bytes = Buffer.allocUnsafe(size);
  bytes.writeUInt32LE(directory.length);
  directory.copy(bytes, 4);
  let offset = 4 + directory.length;
  const bits = Buffer.allocUnsafe(8);
  for (const values of columns.values()) {
    for (let i = 0; i < values.length; i++) {
      bits.writeDoubleLE(values[i]);
      for (let b = 0; b < 8; b++) bytes[offset + b * values.length + i] = bits[b];
    }
    offset += 8 * values.length;
  }
  bytes.write(template, offset);
  return bytes;
}

function decodeDetectionPage(bytes) {
  const directoryEnd = 4 + bytes.readUInt32LE();
  if (directoryEnd >= bytes.length) throw Error("Incomplete detection column directory");
  const directory = JSON.parse(bytes.toString("utf8", 4, directoryEnd));
  const columns = new Map();
  let offset = directoryEnd;
  for (const [key, count] of directory) {
    if (typeof key !== "string" || columns.has(key) || !Number.isSafeInteger(count) ||
        count < 1 || count > (bytes.length - offset) / 8) throw Error("Invalid detection column");
    const values = Buffer.allocUnsafe(8 * count);
    for (let b = 0; b < 8; b++) {
      const plane = offset + b * count;
      for (let i = 0; i < count; i++) values[8 * i + b] = bytes[plane + i];
    }
    columns.set(key, { values, next: 0 });
    offset += values.length;
  }
  const page = JSON.parse(bytes.toString("utf8", offset));
  function restore(object) {
    for (const key of Object.keys(object)) {
      const value = object[key];
      if (typeof value === "number") {
        const col = columns.get(key);
        if (value !== 0 || !col || col.next === col.values.length) throw Error("Invalid detection value");
        object[key] = col.values.readDoubleLE(col.next);
        col.next += 8;
      } else if (value !== null && typeof value === "object") {
        restore(value);
      }
    }
  }
  restore(page);
  for (const col of columns.values()) {
    if (col.next !== col.values.length) throw Error("Unused detection values");
  }
  return page;
}

module.exports = { encodeDetectionPage, decodeDetectionPage };
