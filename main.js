const SERVICE_UUID = 'c5f50001-8280-46da-89f4-6d8051e4aeef';
const COMMAND_UUID = 'c5f50002-8280-46da-89f4-6d8051e4aeef';

function frame(type, sequence, data) {
  if (data.length !== 7) throw new Error('Frame data must contain seven bytes.');
  const bytes = Uint8Array.from([0xa5, 0x5a, type, sequence & 255, ...data, 0]);
  bytes[11] = bytes.slice(0, 11).reduce((sum, b) => sum + b, 0) & 255;
  return Uint8Array.from([0x06, ...bytes]);
}

function validateConfig(config) {
  for (const [key, min, max] of [['track', 50, 500], ['speed', 50, 1000], ['turn', 30, 360]]) {
    const number = Number(config[key]);
    if (!Number.isInteger(number) || number < min || number > max) {
      throw new Error(`${key === 'track' ? 'Axle track' : key === 'speed' ? 'Drive speed' : 'Turn rate'} must be a whole number from ${min} to ${max}.`);
    }
  }
  return { track: Number(config.track), speed: Number(config.speed), turn: Number(config.turn), flags: Number(config.flags || 0) & 7 };
}

function configPacket(sequence, input) {
  const c = validateConfig(input);
  return frame(1, sequence, [c.track & 255, c.track >> 8, c.speed & 255, c.speed >> 8, c.turn & 255, c.turn >> 8, c.flags]);
}

function controlPacket(sequence, state) {
  const axis = (v) => {
    const clamped = Math.max(-1, Math.min(1, Number(v) || 0));
    return 100 + (Math.abs(clamped) <= 0.03 ? 0 : Math.round(clamped * 100));
  };
  return frame(2, sequence, [axis(state.throttle), axis(state.steering), state.collector ? 1 : 0, state.action || 0, 0, 0, 0]);
}


class HubLink extends EventTarget {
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


const $ = (id) => document.getElementById(id);
const link = new HubLink();
const state = { throttle: 0, steering: 0, collector: false, action: 0 };
let config = null;
let paused = false;
let starting = false;
let lastSent = 0;
let turnInProgress = false;
let controlGeneration = 0;
const joysticks = [];

function notice(message) {
  $('notice').textContent = message;
  $('notice').classList.toggle('hidden', !message);
}
function available() { return link.configured && !paused && !starting; }
function refresh() {
  const enabled = available();
  for (const id of ['collector', 'turn-left', 'turn-right']) $(id).disabled = !enabled;
  $('stop').disabled = !link.configured;
  for (const stick of joysticks) {
    stick.element.classList.toggle('enabled', enabled);
    stick.element.setAttribute('aria-disabled', String(!enabled));
  }
  $('collector').classList.toggle('active', state.collector);
  $('collector').textContent = state.collector ? 'Stop collector' : 'Start collector';
  $('collector-status').textContent = state.collector ? 'RUNNING' : 'STANDBY';
  $('collector-light').classList.toggle('active', state.collector);
  $('collector-graphic').classList.toggle('running', state.collector);
  $('stop-label').textContent = paused ? 'RESUME' : 'STOP ALL';
  $('footer-status').textContent = enabled ? 'TOUCH CONTROLS LIVE · RELEASE TO CENTER' : paused ? 'STOPPED · TAP RESUME TO UNLOCK' : 'CONTROLS LOCKED · CONNECT TO DRIVE';
  $('settings-open').disabled = starting;
  $('status-light').classList.toggle('online', enabled);
  const connected = Boolean(link.device?.gatt.connected && link.characteristic);
  $('connect').textContent = connected ? 'Disconnect' : 'Connect hub ↗';
  $('connect').disabled = starting;
  $('start-hub').classList.toggle('hidden', !connected || link.configured || starting);
  $('status-label').textContent = starting ? 'STARTING HUB' : enabled ? 'HUB CONNECTED' : paused ? 'ALL MOTORS STOPPED' : connected ? 'HUB IDLE' : 'HUB OFFLINE';
  $('status-copy').textContent = starting ? 'Waiting for program and robot setup…' : enabled ? `${link.device.name || 'Pybricks Hub'} · controls ready` : paused ? 'Release the sticks, then tap Resume.' : connected ? 'Tap Start hub to run the remote program.' : 'Your robot is one connection away.';
  $('track-display').textContent = config ? `${config.track} mm TRACK` : 'AXLE TRACK NOT SET';
}
function resetControls(action = 0) {
  controlGeneration++;
  state.throttle = 0;
  state.steering = 0;
  state.collector = false;
  state.action = action;
  turnInProgress = false;
  joysticks.forEach((stick) => stick.reset());
  refresh();
}
function stopAll(message = 'All motors stopped. Tap Resume when you are ready.') {
  paused = true;
  resetControls(3);
  notice(message);
  void transmit();
}
function joystick(element, axis, valueId, meterId) {
  let pointer = null;
  const knob = element.querySelector('.stick-knob');
  function set(value, travel = 0) {
    state[axis] = Math.abs(value) <= 0.03 ? 0 : value;
    const amount = Math.round(state[axis] * 100);
    $(valueId).innerHTML = `${amount}<span>%</span>`;
    $(meterId).style.width = `${Math.abs(amount)}%`;
    element.setAttribute('aria-valuenow', String(amount));
    knob.style.transform = axis === 'throttle' ? `translateY(${-travel}px)` : `translateX(${travel}px)`;
  }
  function update(event) {
    const box = element.getBoundingClientRect();
    const range = box.width * 0.29;
    const distance = axis === 'throttle' ? box.top + box.height / 2 - event.clientY : event.clientX - box.left - box.width / 2;
    const travel = Math.max(-range, Math.min(range, distance));
    set(travel / range, travel);
  }
  function release(event) {
    if (event && pointer !== event.pointerId) return;
    pointer = null;
    set(0);
  }
  element.addEventListener('pointerdown', (event) => {
    if (!available() || pointer !== null) return;
    event.preventDefault();
    pointer = event.pointerId;
    element.setPointerCapture(pointer);
    update(event);
  });
  element.addEventListener('pointermove', (event) => { if (event.pointerId === pointer && available()) update(event); });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) element.addEventListener(name, release);
  element.addEventListener('keydown', (event) => {
    if (!available()) return;
    const negative = axis === 'throttle' ? 'ArrowDown' : 'ArrowLeft';
    const positive = axis === 'throttle' ? 'ArrowUp' : 'ArrowRight';
    if ([negative, positive, 'Home', ' '].includes(event.key)) {
      event.preventDefault();
      const value = event.key === negative ? -0.35 : event.key === positive ? 0.35 : 0;
      set(value, value * element.clientWidth * 0.29);
    }
  });
  element.addEventListener('keyup', () => set(0));
  element.addEventListener('blur', () => set(0));
  const instance = { element, reset: () => release() };
  joysticks.push(instance);
}
joystick($('drive-stick'), 'throttle', 'throttle-value', 'throttle-meter');
joystick($('steer-stick'), 'steering', 'steering-value', 'steering-meter');

function readSettings() {
  return validateConfig({ track: $('track').value, speed: $('speed').value, turn: $('turn').value,
    flags: ($('flip-left').checked ? 1 : 0) | ($('flip-right').checked ? 2 : 0) | ($('flip-collector').checked ? 4 : 0) });
}
function populateSettings() {
  if (!config) return;
  for (const key of ['track', 'speed', 'turn']) $(key).value = config[key];
  $('flip-left').checked = Boolean(config.flags & 1);
  $('flip-right').checked = Boolean(config.flags & 2);
  $('flip-collector').checked = Boolean(config.flags & 4);
}
try { const saved = localStorage.getItem('spike-robot-config-v1'); if (saved) config = validateConfig(JSON.parse(saved)); } catch { /* Missing storage or invalid saved settings: ask again. */ }
populateSettings();
$('settings-open').addEventListener('click', () => {
  if (starting) return;
  if (link.configured) stopAll('Robot paused for setup. Save settings, then restart the hub.');
  populateSettings();
  $('setup-dialog').showModal();
});
$('help-open').addEventListener('click', () => {
  if (link.configured) stopAll('Robot paused while instructions are open.');
  $('help-dialog').showModal();
});
for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => button.closest('dialog').close());
$('setup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (starting) { $('setup-error').textContent = 'Wait for the hub to finish starting before changing setup.'; return; }
  try {
    const newConfig = readSettings();
    if (link.configured) { await link.stop(); resetControls(); }
    config = newConfig;
    try { localStorage.setItem('spike-robot-config-v1', JSON.stringify(config)); } catch { /* Settings still work this session. */ }
    $('setup-error').textContent = '';
    $('setup-dialog').close();
    paused = false;
    notice('Setup saved. Connect the hub, or tap Start hub to apply it.');
    refresh();
  } catch (error) { $('setup-error').textContent = error.message; }
});

async function startHub() {
  if (starting) return;
  if (!config) { $('setup-dialog').showModal(); return; }
  starting = true;
  paused = false;
  resetControls();
  notice('Starting the downloaded hub program. Keep the wheels clear.');
  try {
    await link.start(config);
    lastSent = performance.now();
    resetControls();
    notice('Connected. Test direction with the wheels lifted first.');
  } catch (error) {
    notice(error.message);
    try { await link.stop(); } catch { /* Hub-side input-loss failsafe remains active. */ }
  } finally { starting = false; refresh(); }
}
$('connect').addEventListener('click', async () => {
  if (link.device?.gatt.connected) { await link.disconnect(); return; }
  if (!config) { notice('Enter your measured axle track before connecting.'); $('setup-dialog').showModal(); return; }
  try { notice('Choose your Pybricks hub in the Bluetooth device list.'); await link.connect(); await startHub(); }
  catch (error) { notice(error.name === 'NotFoundError' ? 'No hub selected. Make sure the hub is idle and Pybricks Code is disconnected.' : error.message); refresh(); }
});
$('start-hub').addEventListener('click', startHub);
$('collector').addEventListener('click', () => { if (available()) { state.collector = !state.collector; refresh(); void transmit(); } });
for (const [id, action] of [['turn-left', 1], ['turn-right', 2]]) $(id).addEventListener('click', () => {
  if (!available()) return;
  if (state.throttle || state.steering) { notice('Center both sticks before a 90° turn.'); return; }
  if (turnInProgress || state.action) { notice('Finish this turn or move a stick to override it.'); return; }
  state.action = action;
  turnInProgress = true;
  notice(`Turning 90° ${action === 1 ? 'left' : 'right'}. Move either stick to take over.`);
  void transmit();
});
$('stop').addEventListener('click', () => {
  if (!link.configured) return;
  if (!paused) stopAll();
  else {
    paused = false;
    resetControls();
    notice('Controls unlocked. Collector remains off.');
    lastSent = performance.now();
    refresh();
    void transmit();
  }
});
let sending = false;
async function transmit() {
  if (sending || !link.configured || starting || document.hidden) return;
  sending = true;
  const sentAction = state.action;
  const generation = controlGeneration;
  const sentState = { ...state };
  try {
    const success = await link.send(sentState);
    if (success) {
      lastSent = performance.now();
      if (state.action === sentAction && generation === controlGeneration) state.action = 0;
      if (sentState.throttle || sentState.steering) turnInProgress = false;
    }
  } catch (error) { stopAll(`Control write failed: ${error.message}`); }
  finally { sending = false; }
}
setInterval(() => {
  if (!link.configured || starting || document.hidden) return;
  if (!paused && lastSent && performance.now() - lastSent > 600) stopAll('Bluetooth input stalled. The hub failsafe stops all motors. Resume only after the link recovers.');
  void transmit();
}, 100);
link.addEventListener('connected', refresh);
link.addEventListener('disconnect', () => { paused = false; starting = false; resetControls(); notice('Hub disconnected. Drive and collector are stopped by the hub failsafe.'); });
link.addEventListener('stopped', () => { paused = false; resetControls(); notice('Hub program stopped. Tap Start hub to reconnect the controls.'); });
link.addEventListener('log', (event) => {
  const line = event.detail;
  if (line === 'TURN_DONE') { turnInProgress = false; notice('90° turn complete.'); }
  if (line === 'INPUT_LOST') { stopAll('Hub input-loss failsafe activated. Release the sticks, then tap Resume.'); }
  if (line.includes('Error') || line.startsWith('Traceback')) notice(`Hub: ${line}`);
});
async function pauseForBackground() {
  resetControls();
  paused = true;
  if (link.configured) {
    try { await link.stop(); } catch { /* Watchdog covers unreachable BLE. */ }
    notice('Controller was backgrounded. Tap Start hub before driving again.');
  }
  refresh();
}
document.addEventListener('visibilitychange', () => { if (document.hidden) void pauseForBackground(); });
window.addEventListener('pagehide', () => { resetControls(); link.device?.gatt?.disconnect(); });
window.addEventListener('blur', () => { if (link.configured && !document.querySelector('dialog[open]')) stopAll('Focus lost. Robot stopped; tap Resume to drive again.'); });
if (!navigator.bluetooth) notice('Preview the controls here. For a real connection, use the published HTTPS page directly in Chrome on Android.');
else if (window.self !== window.top) notice('Bluetooth may be blocked in embedded Preview. Open the published HTTPS page directly in Android Chrome.');
refresh();
