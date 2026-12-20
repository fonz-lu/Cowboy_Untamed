// Run with: node --test app/test
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFrame, readFrame, percentToFw, fwToPercent, toHex, FrameAssembler, REG, ADDR_MOTOR, ADDR_BIKE } from '../modbus.js';

const hex = (b) => toHex(b).replace(/ /g, '');

test('write frames match the documented commands in IOS.md', () => {
  const cases = [
    [ADDR_MOTOR, REG.SPEED_LIMIT_MODE, 1, '0110000b000102000166eb'],
    [ADDR_MOTOR, REG.SPEED_LIMIT_MODE, 2, '0110000b000102000226ea'],
    [ADDR_MOTOR, REG.FIELD_WEAKENING, percentToFw(15), '011000810001020266390b'],
    [ADDR_MOTOR, REG.FIELD_WEAKENING, percentToFw(18), '0110008100010202e17969'],
    [ADDR_MOTOR, REG.FIELD_WEAKENING, percentToFw(10), '01100081000102019a39ba'],
    [ADDR_MOTOR, REG.FIELD_WEAKENING, percentToFw(20), '011000810001020333f8a4'],
    [ADDR_MOTOR, REG.FIELD_WEAKENING, percentToFw(25), '011000810001020400ba81'],
    [ADDR_MOTOR, REG.FIELD_WEAKENING, 0, '011000810001020000b841'],
    [ADDR_MOTOR, REG.HALL_TRANSITIONS, 8, '011000800001020008b856'],
    [ADDR_MOTOR, REG.HALL_TRANSITIONS, 1, '0110008000010200017850'],
    [ADDR_MOTOR, REG.FLASH, 0x7fff, '011001ff0001027fffc2ef'],
    [ADDR_MOTOR, REG.FLASH, 0, '011001ff0001020000a29f'],
    [ADDR_BIKE, REG.AUTO_UNLOCK, 1, '0a100014000102000117b4'],
    [ADDR_BIKE, REG.AUTO_UNLOCK, 0, '0a1000140001020000d674'],
    [ADDR_BIKE, REG.RESET_PCB, 1, '0a1000f2000102000101b2'],
  ];
  for (const [a, r, v, want] of cases) assert.equal(hex(writeFrame(a, r, v)), want);
});

test('field weakening conversion round-trips', () => {
  assert.equal(fwToPercent(percentToFw(15)), 15);
  assert.throws(() => percentToFw(30));
});

test('read frame has a valid CRC', () => {
  assert.equal(hex(readFrame(1, 11, 1)), '0103000b0001f5c8');
});

test('assembler joins split notifications and rejects bad CRC', () => {
  const a = new FrameAssembler();
  // read reply: addr 1, fn 3, 2 bytes, value 0x0266
  const body = [0x01, 0x03, 0x02, 0x02, 0x66];
  const full = Array.from(writeLikeCrc(body));
  assert.deepEqual(a.push(full.slice(0, 3)), []);
  const [f] = a.push(full.slice(3));
  assert.deepEqual(f.values, [0x0266]);
  // garbage then a write echo
  const echo = Array.from(writeLikeCrc([0x01, 0x10, 0x00, 0x0b, 0x00, 0x01]));
  const out = a.push([0x55, 0x99, ...echo]);
  assert.equal(out.length, 1);
  assert.equal(out[0].reg, 11);
  // exception reply
  const [e] = a.push(Array.from(writeLikeCrc([0x01, 0x83, 0x02])));
  assert.equal(e.error, 2);
});

import { crc16 } from '../modbus.js';
function writeLikeCrc(body) { const c = crc16(body); return Uint8Array.from([...body, c & 0xff, c >> 8]); }
