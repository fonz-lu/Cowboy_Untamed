// Inside the Android APK there is no Web Bluetooth; the app exposes a native
// bridge (window.AndroidBle). This file wraps it in the small part of the
// navigator.bluetooth API that app.js uses. In a normal browser it does nothing.
(function () {
  const native = window.AndroidBle;
  if (!native || navigator.bluetooth) return;

  let nextId = 1;
  const calls = new Map();
  const call = (fn, ...args) => new Promise((resolve, reject) => {
    const id = nextId++;
    calls.set(id, { resolve, reject });
    native[fn](id, ...args);
  });
  window.__bleResult = (id, ok, value, message) => {
    const c = calls.get(id);
    if (!c) return;
    calls.delete(id);
    if (ok) c.resolve(value);
    else { const e = new Error(message); e.name = value; c.reject(e); }
  };

  const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
  const bytes = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));

  class Emitter {
    constructor() { this.l = {}; }
    addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
    removeEventListener(t, f) { this.l[t] = (this.l[t] || []).filter((x) => x !== f); }
    emit(t, ev) { (this.l[t] || []).forEach((f) => f(ev)); }
  }

  let current = null;

  window.__bleEvent = (type, data) => {
    if (!current) return;
    if (type === 'notify') {
      const u8 = bytes(data);
      current.tx.value = new DataView(u8.buffer);
      current.tx.emit('characteristicvaluechanged', { target: current.tx });
    } else if (type === 'disconnected') {
      current.gatt.connected = false;
      current.emit('gattserverdisconnected', { target: current });
    }
  };

  class Characteristic extends Emitter {
    constructor(uuid) { super(); this.uuid = uuid; this.properties = { writeWithoutResponse: true, write: true, notify: true }; }
    startNotifications() { return call('startNotifications').then(() => this); }
    writeValueWithoutResponse(data) { return call('write', hex(toU8(data)), false); }
    writeValueWithResponse(data) { return call('write', hex(toU8(data)), true); }
    writeValue(data) { return this.writeValueWithResponse(data); }
  }
  const toU8 = (d) => d instanceof Uint8Array ? d : new Uint8Array(d.buffer || d, d.byteOffset || 0, d.byteLength);

  const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
  const TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

  class Device extends Emitter {
    constructor(info) {
      super();
      this.name = info.name; this.id = info.id;
      this.rx = new Characteristic(RX); this.tx = new Characteristic(TX);
      const dev = this;
      this.gatt = {
        connected: false, device: dev,
        async connect() { await call('connect'); this.connected = true; return this; },
        disconnect() { native.disconnect(); },
        async getPrimaryService(uuid) {
          if (String(uuid).toLowerCase() !== NUS) throw Object.assign(new Error('Only the UART service is supported'), { name: 'NotFoundError' });
          return { uuid: NUS, getCharacteristic: async (c) => (String(c).toLowerCase() === RX ? dev.rx : dev.tx) };
        },
      };
    }
  }

  Object.defineProperty(navigator, 'bluetooth', {
    configurable: true,
    value: {
      async requestDevice(options = {}) {
        const info = await call('requestDevice', !!options.acceptAllDevices);
        current = new Device(info);
        return current;
      },
      getAvailability: async () => true,
    },
  });
  window.__isAndroidApp = true;
})();
