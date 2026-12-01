import { SERVICE_UUID, COMMAND_UUID, configPacket, controlPacket } from './protocol.js';

export class HubLink extends EventTarget {
  constructor(bluetooth = globalThis.navigator?.bluetooth) {
    super();
    this.bluetooth = bluetooth;
    this.device = null;
    this.characteristic = null;
    this.configured = false;
    this.sequence = 0;
    this.busy = false;
    this.inFlight = null;
    this.text = '';
    this.pending = new Map();
    this.onDisconnected = () => this.clear('Bluetooth disconnected.');
    this.onNotification = (event) => this.receive(event.target.value);
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  clear(reason) {
    this.configured = false;
    this.busy = false;
    this.characteristic = null;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error(reason)); }
    this.pending.clear();
    this.emit('disconnect', reason);
  }
  async connect() {
    if (!this.bluetooth) throw new Error('Open this controller directly in Chrome on Android. Web Bluetooth is not available in this browser.');
    this.device = await this.bluetooth.requestDevice({ filters: [{ services: [SERVICE_UUID] }] });
    this.device.addEventListener('gattserverdisconnected', this.onDisconnected);
    const server = await this.device.gatt.connect();
    try {
      const service = await server.getPrimaryService(SERVICE_UUID);
      this.characteristic = await service.getCharacteristic(COMMAND_UUID);
      this.characteristic.addEventListener('characteristicvaluechanged', this.onNotification);
      await this.characteristic.startNotifications();
      this.text = '';
      this.emit('connected', this.device.name || 'Pybricks Hub');
    } catch (error) { this.device.gatt.disconnect(); this.clear(error.message); throw error; }
  }
  async write(bytes) {
    const characteristic = this.characteristic;
    if (!characteristic || !this.device?.gatt.connected) throw new Error('The hub is not connected.');
    if (this.busy) throw new Error('A Bluetooth command is still in progress.');
    this.busy = true;
    try {
      this.inFlight = characteristic.writeValueWithResponse(bytes);
      await this.inFlight;
    } finally {
      this.busy = false;
      this.inFlight = null;
    }
  }
  expect(line, timeout = 6000) {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    const timer = setTimeout(() => {
      this.pending.delete(line);
      reject(new Error(`No ${line === 'SPIKE_READY' ? 'ready signal' : 'configuration confirmation'} from the hub. Check that the matching program is downloaded and all motors are plugged in.`));
    }, timeout);
    this.pending.set(line, { resolve, reject, timer });
    // Attach a rejection handler immediately; the caller still awaits the original promise.
    promise.catch(() => {});
    return promise;
  }
  cancelExpect(line, error) {
    const pending = this.pending.get(line);
    if (pending) { clearTimeout(pending.timer); this.pending.delete(line); pending.reject(error); }
  }
  async start(config) {
    this.configured = false;
    const ready = this.expect('SPIKE_READY');
    try { await this.write(Uint8Array.of(1)); } catch (error) { this.cancelExpect('SPIKE_READY', error); throw error; }
    await ready;
    const configured = this.expect('CONFIG_OK', 4000);
    try { await this.write(configPacket(this.sequence++, config)); } catch (error) { this.cancelExpect('CONFIG_OK', error); throw error; }
    await configured;
    this.configured = true;
    this.emit('ready');
  }
  async send(state) {
    if (!this.configured || this.busy) return false;
    await this.write(controlPacket(this.sequence++, state));
    return true;
  }
  async stop() {
    this.configured = false;
    if (this.inFlight) {
      try { await this.inFlight; } catch { /* Still try the priority stop if connected. */ }
    }
    if (this.characteristic && !this.busy) await this.write(Uint8Array.of(0));
  }
  async disconnect() {
    try { await this.stop(); } finally { this.device?.gatt?.disconnect(); this.clear('Bluetooth disconnected.'); }
  }
  receive(view) {
    if (!view?.byteLength) return;
    if (view.getUint8(0) === 0 && view.byteLength >= 5) {
      const running = Boolean(view.getUint32(1, true) & 64);
      if (this.configured && !running) { this.configured = false; this.emit('stopped'); }
      return;
    }
    if (view.getUint8(0) !== 1) return;
    this.text += new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset + 1, view.byteLength - 1));
    if (this.text.length > 4000) this.text = this.text.slice(-2000);
    let newline;
    while ((newline = this.text.indexOf('\n')) >= 0) {
      const line = this.text.slice(0, newline).trim();
      this.text = this.text.slice(newline + 1);
      const pending = this.pending.get(line);
      if (pending) { clearTimeout(pending.timer); this.pending.delete(line); pending.resolve(); }
      if (line === 'CONFIG_ERROR') this.cancelExpect('CONFIG_OK', new Error('The hub rejected these settings. Check axle track, speed and turn rate.'));
      this.emit('log', line);
    }
  }
}
