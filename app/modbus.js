// Modbus RTU framing for the Cowboy motor controller (ASI BAC family),
// sent over the Nordic UART Service. Register addresses come from the
// community documentation in IOS.md / README.md of this repository.

export const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // phone -> bike
export const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // bike -> phone

export const ADDR_MOTOR = 0x01; // motor controller
export const ADDR_BIKE = 0x0a;  // bike main board (auto unlock, reset)

export const REG = {
  SPEED_LIMIT_MODE: 11,  // 1 = torque mode (no speed limit), 2 = speed limited (stock)
  HALL_TRANSITIONS: 128, // hall interpolation transitions, stock 1
  FIELD_WEAKENING: 129,  // 4096 = 100 %
  FLASH: 511,            // 0x7fff = store to flash, 0x0000 = close flash
  AUTO_UNLOCK: 0x14,     // on ADDR_BIKE, C1+ only
  RESET_PCB: 0xf2,       // on ADDR_BIKE
};

export const FW_FULL_SCALE = 4096;
export const FW_MAX_PERCENT = 25;

export function crc16(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

function withCrc(body) {
  const c = crc16(body);
  return Uint8Array.from([...body, c & 0xff, c >>> 8]);
}

// Function 0x10: write multiple registers (the form the documented commands use).
export function writeFrame(addr, reg, values) {
  const vals = Array.isArray(values) ? values : [values];
  const body = [addr, 0x10, reg >>> 8, reg & 0xff, 0, vals.length, vals.length * 2];
  for (const v of vals) body.push((v >>> 8) & 0xff, v & 0xff);
  return withCrc(body);
}

// Function 0x03: read holding registers.
export function readFrame(addr, reg, count = 1) {
  return withCrc([addr, 0x03, reg >>> 8, reg & 0xff, count >>> 8, count & 0xff]);
}

export function percentToFw(pct) {
  if (!(pct >= 0 && pct <= FW_MAX_PERCENT)) throw new RangeError(`Field weakening must be 0–${FW_MAX_PERCENT} %`);
  return Math.round((pct / 100) * FW_FULL_SCALE);
}

export function fwToPercent(v) {
  return Math.round((v / FW_FULL_SCALE) * 1000) / 10;
}

export const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');

export function parseHex(text) {
  const clean = text.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
  if (!clean.length || clean.length % 2) throw new Error('Hex must have an even number of digits');
  return Uint8Array.from(clean.match(/../g), (h) => parseInt(h, 16));
}

// Expected length of a response frame, given what has arrived so far, or 0 if unknown yet.
function expectedLength(buf) {
  if (buf.length < 2) return 0;
  const fn = buf[1];
  if (fn & 0x80) return 5;                     // exception: addr fn code crc crc
  if (fn === 0x03 || fn === 0x04) return buf.length < 3 ? 0 : 5 + buf[2];
  if (fn === 0x06 || fn === 0x10) return 8;    // echo of addr/reg/value-or-count
  return -1;                                   // unknown function: can't frame it
}

// Collects notification chunks (BLE splits frames at ~20 bytes) into whole,
// CRC-checked Modbus frames. Bytes that cannot be framed are dropped.
export class FrameAssembler {
  constructor() { this.buf = []; }

  push(chunk) {
    this.buf.push(...chunk);
    const frames = [];
    for (;;) {
      const len = expectedLength(this.buf);
      if (len === -1) { this.buf.shift(); continue; }
      if (len === 0 || this.buf.length < len) break;
      const raw = Uint8Array.from(this.buf.slice(0, len));
      const crc = raw[len - 2] | (raw[len - 1] << 8);
      if (crc !== crc16(raw.subarray(0, len - 2))) { this.buf.shift(); continue; }
      this.buf.splice(0, len);
      frames.push(decodeFrame(raw));
    }
    return frames;
  }

  reset() { this.buf = []; }
}

export function decodeFrame(raw) {
  const addr = raw[0];
  const fn = raw[1];
  if (fn & 0x80) return { addr, fn: fn & 0x7f, error: raw[2], raw };
  if (fn === 0x03 || fn === 0x04) {
    const values = [];
    for (let i = 0; i < raw[2]; i += 2) values.push((raw[3 + i] << 8) | raw[4 + i]);
    return { addr, fn, values, raw };
  }
  return { addr, fn, reg: (raw[2] << 8) | raw[3], value: (raw[4] << 8) | raw[5], raw };
}

export const MODBUS_ERRORS = {
  1: 'illegal function', 2: 'illegal register address', 3: 'illegal value',
  4: 'device failure', 6: 'device busy',
};
