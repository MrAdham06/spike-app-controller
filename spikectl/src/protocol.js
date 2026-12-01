export const SERVICE_UUID = 'c5f50001-8280-46da-89f4-6d8051e4aeef';
export const COMMAND_UUID = 'c5f50002-8280-46da-89f4-6d8051e4aeef';

export function frame(type, sequence, data) {
  if (data.length !== 7) throw new Error('Frame data must contain seven bytes.');
  const bytes = Uint8Array.from([0xa5, 0x5a, type, sequence & 255, ...data, 0]);
  bytes[11] = bytes.slice(0, 11).reduce((sum, b) => sum + b, 0) & 255;
  return Uint8Array.from([0x06, ...bytes]);
}

export function validateConfig(config) {
  for (const [key, min, max] of [['track', 50, 500], ['speed', 50, 1000], ['turn', 30, 360]]) {
    const number = Number(config[key]);
    if (!Number.isInteger(number) || number < min || number > max) {
      throw new Error(`${key === 'track' ? 'Axle track' : key === 'speed' ? 'Drive speed' : 'Turn rate'} must be a whole number from ${min} to ${max}.`);
    }
  }
  return { track: Number(config.track), speed: Number(config.speed), turn: Number(config.turn), flags: Number(config.flags || 0) & 7 };
}

export function configPacket(sequence, input) {
  const c = validateConfig(input);
  return frame(1, sequence, [c.track & 255, c.track >> 8, c.speed & 255, c.speed >> 8, c.turn & 255, c.turn >> 8, c.flags]);
}

export function controlPacket(sequence, state) {
  const axis = (v) => {
    const clamped = Math.max(-1, Math.min(1, Number(v) || 0));
    return 100 + (Math.abs(clamped) <= 0.03 ? 0 : Math.round(clamped * 100));
  };
  return frame(2, sequence, [axis(state.throttle), axis(state.steering), state.collector ? 1 : 0, state.action || 0, 0, 0, 0]);
}
