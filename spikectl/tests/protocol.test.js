import test from 'node:test';
import assert from 'node:assert/strict';
import { configPacket, controlPacket, validateConfig } from '../src/protocol.js';
import { HubLink } from '../src/ble.js';

const config = { track: 160, speed: 400, turn: 150, flags: 5 };
function valid(packet) {
  assert.equal(packet.length, 13);
  assert.equal(packet[0], 6);
  assert.deepEqual([...packet.slice(1, 3)], [0xa5, 0x5a]);
  assert.equal(packet[12], packet.slice(1, 12).reduce((a, b) => a + b, 0) & 255);
}
test('configuration uses exact 12-byte frame and little-endian units', () => {
  const packet = configPacket(258, config);
  valid(packet);
  assert.deepEqual([...packet], [6, 165, 90, 1, 2, 160, 0, 144, 1, 150, 0, 5, 206]);
});
test('two-axis joystick controls map up to forward and right to positive steering', () => {
  const packet = controlPacket(7, { throttle: 1, steering: -1, collector: true, action: 2 });
  valid(packet);
  assert.deepEqual([...packet.slice(5, 12)], [200, 0, 1, 2, 0, 0, 0]);
});
test('center/deadzone and axis clamping never send invalid control bytes', () => {
  const center = controlPacket(0, { throttle: 0.02, steering: -0.03, collector: false });
  assert.deepEqual([...center.slice(5, 12)], [100, 100, 0, 0, 0, 0, 0]);
  const edge = controlPacket(0, { throttle: 8, steering: -8 });
  assert.deepEqual([...edge.slice(5, 7)], [200, 0]);
});
test('unknown axle track is rejected instead of assuming a chassis measurement', () => {
  for (const track of ['', 0, 501, 159.5, undefined]) assert.throws(() => validateConfig({ ...config, track }));
  assert.throws(() => validateConfig({ ...config, speed: 1001 }));
  assert.throws(() => validateConfig({ ...config, turn: 20 }));
});
function stdout(link, text) {
  const bytes = Uint8Array.from([1, ...new TextEncoder().encode(text)]);
  link.receive(new DataView(bytes.buffer));
}
function fakeLink() {
  const link = new HubLink(null);
  const writes = [];
  link.device = { name: 'test', gatt: { connected: true } };
  link.characteristic = { async writeValueWithResponse(bytes) {
    writes.push([...bytes]);
    if (bytes.length === 1 && bytes[0] === 1) stdout(link, 'SPIKE_');
    if (bytes.length === 1 && bytes[0] === 1) stdout(link, 'READY\n');
    if (bytes[3] === 1 && bytes[0] === 6) stdout(link, 'CONFIG_OK\n');
  } };
  return { link, writes };
}
test('program starts and settings confirm before motion packets are enabled', async () => {
  const { link, writes } = fakeLink();
  assert.equal(await link.send({}), false);
  await link.start(config);
  assert.equal(link.configured, true);
  assert.deepEqual(writes[0], [1]);
  assert.equal(writes[1][3], 1);
  assert.equal(await link.send({ throttle: 0, steering: 0 }), true);
  assert.equal(writes[2][3], 2);
});
test('busy BLE writes skip heartbeats instead of accumulating a stale command queue', async () => {
  const { link, writes } = fakeLink();
  link.configured = true;
  link.busy = true;
  assert.equal(await link.send({ collector: true }), false);
  assert.equal(writes.length, 0);
});
test('stdout parsing respects byte offsets and complete lines', () => {
  const { link } = fakeLink();
  const lines = [];
  link.addEventListener('log', (e) => lines.push(e.detail));
  const data = Uint8Array.of(99, 1, ...new TextEncoder().encode('TURN_DONE\n'), 99);
  link.receive(new DataView(data.buffer, 1, data.length - 2));
  assert.deepEqual(lines, ['TURN_DONE']);
});
test('stopping program disables control packets and sends stop opcode', async () => {
  const { link, writes } = fakeLink();
  link.configured = true;
  await link.stop();
  assert.equal(link.configured, false);
  assert.deepEqual(writes.at(-1), [0]);
  assert.equal(await link.send({ collector: true }), false);
});

test('stop waits for an in-flight control packet, then sends the priority stop', async () => {
  const { link, writes } = fakeLink();
  let release;
  link.configured = true;
  link.characteristic.writeValueWithResponse = (bytes) => {
    writes.push([...bytes]);
    return bytes[0] === 6 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve();
  };
  const control = link.send({ collector: true });
  const stopping = link.stop();
  assert.equal(link.configured, false);
  assert.equal(writes.length, 1);
  release();
  await Promise.all([control, stopping]);
  assert.deepEqual(writes.at(-1), [0]);
});
