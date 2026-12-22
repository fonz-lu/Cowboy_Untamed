import {
  NUS_SERVICE, NUS_RX, NUS_TX, ADDR_MOTOR, ADDR_BIKE, REG, MODBUS_ERRORS,
  writeFrame, readFrame, percentToFw, fwToPercent, toHex, parseHex, crc16, FrameAssembler,
} from './modbus.js';

const $ = (id) => document.getElementById(id);
const REPLY_TIMEOUT_MS = 1500;

// ---------- log ----------
function log(msg, kind = '') {
  const line = document.createElement('div');
  line.className = kind;
  line.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $('log').prepend(line);
}

// ---------- BLE + Modbus transport ----------
class Bike {
  device = null; rx = null; tx = null;
  assembler = new FrameAssembler();
  pending = null;           // { addr, fn, resolve, reject, timer }
  queue = Promise.resolve();
  onDisconnect = () => {};

  get connected() { return !!this.device?.gatt?.connected; }

  async connect(showAll) {
    const options = showAll
      ? { acceptAllDevices: true, optionalServices: [NUS_SERVICE] }
      : { filters: [{ namePrefix: 'COWBOY' }, { namePrefix: 'Cowboy' }, { services: [NUS_SERVICE] }], optionalServices: [NUS_SERVICE] };
    this.device = await navigator.bluetooth.requestDevice(options);
    this.device.addEventListener('gattserverdisconnected', () => this.#dropped());
    log(`Connecting to ${this.device.name || 'device'}…`);
    const server = await this.device.gatt.connect();
    let service;
    try { service = await server.getPrimaryService(NUS_SERVICE); }
    catch { throw new Error('This device has no Nordic UART service. Is it your Cowboy? Is the Cowboy app fully closed?'); }
    this.rx = await service.getCharacteristic(NUS_RX);
    this.tx = await service.getCharacteristic(NUS_TX);
    this.tx.addEventListener('characteristicvaluechanged', (e) => this.#onData(e.target.value));
    await this.tx.startNotifications();
    this.assembler.reset();
  }

  disconnect() { this.device?.gatt?.connected && this.device.gatt.disconnect(); }

  #dropped() {
    this.pending?.reject(new Error('Bike disconnected'));
    this.pending = null;
    this.onDisconnect();
  }

  #onData(view) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    for (const f of this.assembler.push(bytes)) {
      log(`← ${toHex(f.raw)}`, 'rx');
      const p = this.pending;
      if (p && f.addr === p.addr && (p.fn === null || f.fn === p.fn)) {
        clearTimeout(p.timer);
        this.pending = null;
        f.error ? p.reject(new Error(`Bike refused: ${MODBUS_ERRORS[f.error] || 'error ' + f.error}`)) : p.resolve(f);
      }
    }
  }

  async #write(frame) {
    const canNoResp = this.rx.properties.writeWithoutResponse;
    for (let i = 0; i < frame.length; i += 20) {
      const part = frame.slice(i, i + 20);
      canNoResp ? await this.rx.writeValueWithoutResponse(part) : await this.rx.writeValueWithResponse(part);
    }
  }

  // Requests are serialised: one outstanding Modbus transaction at a time.
  request(frame, { expectFn = frame[1], optionalReply = false } = {}) {
    const run = async () => {
      if (!this.connected) throw new Error('Not connected');
      const reply = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending = null;
          optionalReply ? resolve(null) : reject(new Error('No reply from bike (timeout)'));
        }, REPLY_TIMEOUT_MS);
        this.pending = { addr: frame[0], fn: expectFn, resolve, reject, timer };
      });
      log(`→ ${toHex(frame)}`, 'tx');
      await this.#write(frame);
      return reply;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async read(addr, reg, count = 1) {
    const f = await this.request(readFrame(addr, reg, count));
    return f.values;
  }

  write(addr, reg, value) {
    return this.request(writeFrame(addr, reg, value), { optionalReply: true });
  }
}

const bike = new Bike();

// ---------- UI helpers ----------
function setConnected(on, name = '') {
  document.body.classList.toggle('connected', on);
  $('status').textContent = on ? `Connected · ${name}` : 'Not connected';
  $('status').className = `pill ${on ? 'on' : 'off'}`;
  $('connect').hidden = on;
  $('disconnect').hidden = !on;
}

function confirmDialog(text) {
  return new Promise((resolve) => {
    const dlg = $('confirm');
    $('confirmText').textContent = text;
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'yes'), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
  });
}

// Wraps a button handler: disables UI while running, reports errors in the log.
function action(fn) {
  return async (ev) => {
    const btn = ev?.currentTarget;
    document.body.classList.add('busy');
    try { await fn(ev); }
    catch (e) { if (e?.name !== 'NotFoundError') log(e.message || String(e), 'err'); }
    finally { document.body.classList.remove('busy'); btn?.blur?.(); }
  };
}

function parseNum(text) {
  const t = String(text).trim();
  const n = /^0x/i.test(t) ? parseInt(t, 16) : Number(t);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`"${text}" is not a number from 0 to 65535`);
  return n;
}

// ---------- original values ----------
// Factory field weakening and hall values differ per model and firmware, so
// there is no universal "stock". The user records their own bike's values.
let last = null; // { mode, fw, hall } from the latest complete read

const originalKey = () => `original:${bike.device?.id}`;
function getOriginal() {
  try { return JSON.parse(localStorage.getItem(originalKey())); } catch { return null; }
}
const describe = (v) => `field weakening ${fwToPercent(v.fw)} %, hall transitions ${v.hall}`;

function showOriginal() {
  const o = getOriginal();
  $('original').textContent = o ? `Saved original: ${describe(o)}` : 'No original values saved yet.';
  $('stock').disabled = !o;
}

function storeOriginal(v) {
  localStorage.setItem(originalKey(), JSON.stringify({ fw: v.fw, hall: v.hall }));
  showOriginal();
  log(`Original values saved: ${describe(v)}`, 'ok');
}

// Called before field weakening or hall is changed, so there is always a way back.
async function ensureOriginal() {
  if (getOriginal()) return true;
  if (!last) throw new Error('Read the settings from the bike first');
  if (!(await confirmDialog(`Your original values are not saved yet. Save the current ones (${describe(last)}) as original and continue? Cancel if you already changed them.`))) return false;
  storeOriginal(last);
  return true;
}

// ---------- reading state ----------
async function readSettings() {
  const show = (id, text) => { $(id).textContent = text; };
  last = null;
  let mode;
  try {
    [mode] = await bike.read(ADDR_MOTOR, REG.SPEED_LIMIT_MODE);
    show('v-limit', mode === 1 ? 'Removed' : mode === 2 ? 'Stock (limited)' : `Unknown (${mode})`);
    document.querySelectorAll('[data-limit]').forEach((b) => b.classList.toggle('active', +b.dataset.limit === mode));
  } catch (e) { show('v-limit', '?'); throw e; }
  const [fw] = await bike.read(ADDR_MOTOR, REG.FIELD_WEAKENING);
  show('v-fw', `${fwToPercent(fw)} %`);
  $('fw').value = fwToPercent(fw); $('fwOut').textContent = `${$('fw').value} %`;
  const [hall] = await bike.read(ADDR_MOTOR, REG.HALL_TRANSITIONS);
  show('v-hall', String(hall));
  $('hall').max = Math.max(60, hall);
  $('hall').value = hall; $('hallOut').textContent = $('hall').value;
  last = { mode, fw, hall };
  showOriginal();
  log('Settings read from bike', 'ok');
}

async function writeAndVerify(reg, value, label) {
  await bike.write(ADDR_MOTOR, reg, value);
  const [now] = await bike.read(ADDR_MOTOR, reg);
  if (now !== value) throw new Error(`${label}: bike reports ${now}, expected ${value}. Firmware may be overriding it.`);
  log(label, 'ok');
}

// ---------- wiring ----------
if (!('bluetooth' in navigator)) {
  $('unsupported').hidden = false;
  $('connect').disabled = true;
}

bike.onDisconnect = () => { setConnected(false); log('Disconnected', 'err'); };

$('connect').addEventListener('click', action(async () => {
  await bike.connect($('showAll').checked);
  setConnected(true, bike.device.name || 'bike');
  log('Connected', 'ok');
  await readSettings().catch((e) => log(`Could not read settings: ${e.message}. Unlock the bike, close the Cowboy app, then tap "Read from bike".`, 'err'));
}));
$('disconnect').addEventListener('click', () => bike.disconnect());
$('refresh').addEventListener('click', action(readSettings));

document.querySelectorAll('[data-limit]').forEach((b) => b.addEventListener('click', action(async () => {
  const mode = +b.dataset.limit;
  if (mode === 1 && !(await confirmDialog('Remove the speed limit? This is not road-legal in most countries. It resets when you lock the bike unless you save to flash.'))) return;
  await writeAndVerify(REG.SPEED_LIMIT_MODE, mode, mode === 1 ? 'Speed limit removed' : 'Speed limit restored');
  await readSettings();
})));

$('fw').addEventListener('input', () => { $('fwOut').textContent = `${$('fw').value} %`; });
$('hall').addEventListener('input', () => { $('hallOut').textContent = $('hall').value; });

$('applyFw').addEventListener('click', action(async () => {
  const pct = +$('fw').value;
  if (pct > 20 && !(await confirmDialog(`${pct} % field weakening is above the recommended maximum and may damage the motor. Continue?`))) return;
  if (!(await ensureOriginal())) return;
  await writeAndVerify(REG.FIELD_WEAKENING, percentToFw(pct), `Field weakening set to ${pct} %`);
  await readSettings();
}));

$('applyHall').addEventListener('click', action(async () => {
  const hall = +$('hall').value;
  if (!(await ensureOriginal())) return;
  await writeAndVerify(REG.HALL_TRANSITIONS, hall, `Hall transitions set to ${hall}`);
  await readSettings();
}));

$('remember').addEventListener('click', action(async () => {
  await readSettings();
  if (await confirmDialog(`Save these as your bike's original values? ${describe(last)}`)) storeOriginal(last);
}));

$('stock').addEventListener('click', action(async () => {
  const o = getOriginal();
  if (!o) throw new Error('No original values saved for this bike');
  await writeAndVerify(REG.SPEED_LIMIT_MODE, 2, 'Speed limit restored');
  await writeAndVerify(REG.FIELD_WEAKENING, o.fw, `Field weakening restored to ${fwToPercent(o.fw)} %`);
  await writeAndVerify(REG.HALL_TRANSITIONS, o.hall, `Hall transitions restored to ${o.hall}`);
  await readSettings();
}));

$('flash').addEventListener('click', action(async () => {
  if (!(await confirmDialog('Save the current settings permanently to the controller flash? Only do this after a test ride.'))) return;
  await bike.write(ADDR_MOTOR, REG.FLASH, 0x7fff);
  await bike.write(ADDR_MOTOR, REG.FLASH, 0x0000);
  log('Saved to flash', 'ok');
}));

$('autoOn').addEventListener('click', action(async () => { await bike.write(ADDR_BIKE, REG.AUTO_UNLOCK, 1); log('Auto unlock enabled', 'ok'); }));
$('autoOff').addEventListener('click', action(async () => { await bike.write(ADDR_BIKE, REG.AUTO_UNLOCK, 0); log('Auto unlock disabled', 'ok'); }));
$('reset').addEventListener('click', action(async () => {
  if (!(await confirmDialog('Restart the bike PCB? The connection will drop; reconnect afterwards.'))) return;
  await bike.write(ADDR_BIKE, REG.RESET_PCB, 1);
  log('Restart sent', 'ok');
}));

$('rawRead').addEventListener('click', action(async () => {
  const addr = +$('rawAddr').value, reg = parseNum($('rawReg').value), count = +$('rawCount').value || 1;
  const vals = await bike.read(addr, reg, count);
  vals.forEach((v, i) => log(`reg ${reg + i} (0x${(reg + i).toString(16)}) = ${v} (0x${v.toString(16).padStart(4, '0')})`, 'ok'));
}));
$('rawWrite').addEventListener('click', action(async () => {
  const addr = +$('rawAddr').value, reg = parseNum($('rawReg').value), val = parseNum($('rawVal').value);
  if (!(await confirmDialog(`Write ${val} to register ${reg} on device 0x${addr.toString(16)}?`))) return;
  await bike.write(addr, reg, val);
  const [now] = await bike.read(addr, reg);
  log(`reg ${reg} now ${now}`, now === val ? 'ok' : 'err');
}));
$('rawSend').addEventListener('click', action(async () => {
  let bytes = parseHex($('rawHex').value);
  const tail = bytes.length > 2 ? bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8) : -1;
  if (tail !== crc16(bytes.subarray(0, bytes.length - 2))) {
    const c = crc16(bytes);
    bytes = Uint8Array.from([...bytes, c & 0xff, c >>> 8]);
  }
  if (!(await confirmDialog(`Send ${toHex(bytes)}?`))) return;
  await bike.request(bytes, { expectFn: null, optionalReply: true });
}));

$('clearLog').addEventListener('click', () => { $('log').textContent = ''; });

if ('serviceWorker' in navigator && location.protocol === 'https:' && !window.__isAndroidApp) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
