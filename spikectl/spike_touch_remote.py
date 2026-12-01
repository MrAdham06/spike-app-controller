# SPDX-License-Identifier: MIT
"""SPIKE Touch Remote hub program for a LEGO SPIKE Prime running Pybricks.

The tablet sends 0x06 followed by a 12-byte frame to the Pybricks stdin
characteristic. This program never performs a blocking multi-byte read: stdin
is polled and consumed one byte at a time, and only complete, checksummed
control frames refresh the 600 ms deadman timer.

Gyro-assisted DriveBase turns are enabled. The hub must be mounted flat in
its normal/default orientation, and the robot should start on a level surface.
"""

SERVICE_UUID = "c5f50001-8280-46da-89f4-6d8051e4aeef"
COMMAND_CHARACTERISTIC_UUID = "c5f50002-8280-46da-89f4-6d8051e4aeef"
STDIN_WRITE_PREFIX = 0x06

SOF_0 = 0xA5
SOF_1 = 0x5A
FRAME_SIZE = 12
WATCHDOG_TIMEOUT_MS = 600
MAX_DRAIN_BYTES_PER_LOOP = 64

# Requested 44 mm radius multiplied by 1.4; store the exact decimal values.
WHEEL_RADIUS_MM = 61.6
WHEEL_DIAMETER_MM = 123.2


def _as_byte(value):
    """Convert a one-byte read result (int, bytes, bytearray, or str) to int."""
    if isinstance(value, int):
        return value & 0xFF
    if isinstance(value, (bytes, bytearray)):
        if len(value) != 1:
            raise ValueError("expected exactly one byte")
        return value[0]
    if isinstance(value, str):
        if len(value) != 1:
            raise ValueError("expected exactly one character")
        return ord(value)
    raise TypeError("stdin must yield one byte at a time")


class FrameParser:
    """Incremental A5 5A frame parser; ignores the BLE stdin 0x06 prefix."""

    def __init__(self):
        self._buffer = bytearray()

    def feed(self, incoming):
        """Feed one byte (or a short test chunk) and return complete frames.

        Each returned frame is ``(type, sequence, data_bytes)``. Bytes outside
        a valid frame, including 0x06, are discarded while retaining a
        possible partial A5 5A header. A bad checksum drops only the first
        candidate byte, allowing the next header to be found without waiting
        for another BLE write.
        """
        if isinstance(incoming, (bytes, bytearray)):
            source = incoming
        elif isinstance(incoming, str):
            source = incoming
        else:
            source = (_as_byte(incoming),)

        frames = []
        for item in source:
            byte = _as_byte(item) if not isinstance(item, int) else item & 0xFF
            self._buffer.append(byte)
            while True:
                try:
                    start = self._buffer.index(SOF_0)
                except ValueError:
                    self._buffer.clear()
                    break
                if start:
                    del self._buffer[:start]
                if len(self._buffer) < 2:
                    break
                if self._buffer[1] != SOF_1:
                    del self._buffer[0]
                    continue
                if len(self._buffer) < FRAME_SIZE:
                    break

                candidate = self._buffer[:FRAME_SIZE]
                if (sum(candidate[:11]) & 0xFF) == candidate[11]:
                    frames.append((candidate[2], candidate[3], bytes(candidate[4:11])))
                    del self._buffer[:FRAME_SIZE]
                else:
                    del self._buffer[0]
        return frames


def decode_config(data):
    """Validate and decode the seven-byte TYPE 1 configuration payload."""
    if len(data) != 7:
        return None
    axle_track_mm = data[0] | (data[1] << 8)
    max_drive_speed = data[2] | (data[3] << 8)
    max_turn_rate = data[4] | (data[5] << 8)
    direction_flags = data[6]
    if not 50 <= axle_track_mm <= 500:
        return None
    if not 50 <= max_drive_speed <= 1000:
        return None
    if not 30 <= max_turn_rate <= 360:
        return None
    if direction_flags > 7:
        return None
    return {
        "axle_track_mm": axle_track_mm,
        "max_drive_speed": max_drive_speed,
        "max_turn_rate": max_turn_rate,
        "direction_flags": direction_flags,
    }


def decode_control(data):
    """Validate and decode the seven-byte TYPE 2 control payload."""
    if len(data) != 7:
        return None
    throttle = data[0]
    steering = data[1]
    collector = data[2]
    action = data[3]
    if throttle > 200 or steering > 200:
        return None
    if collector not in (0, 1) or action not in (0, 1, 2, 3):
        return None
    if data[4] != 0 or data[5] != 0 or data[6] != 0:
        return None
    return {
        "throttle": throttle,
        "steering": steering,
        "collector": collector,
        "action": action,
    }


def geometry_for_track(axle_track_mm):
    """Return the configured DriveBase geometry without inventing track width."""
    return (WHEEL_DIAMETER_MM, axle_track_mm)


def axis_to_signed(value):
    """Map 0..200 to -100..100, with only a +/-3 deadzone around 100."""
    delta = value - 100
    if -3 <= delta <= 3:
        return 0
    return delta


def watchdog_expired(last_control_ms, now_ms, ticks_diff=None):
    """Whether a fresh, valid control frame is at least 600 ms old."""
    if last_control_ms is None:
        return True
    if ticks_diff is None:
        elapsed = now_ms - last_control_ms
    else:
        elapsed = ticks_diff(now_ms, last_control_ms)
    return elapsed >= WATCHDOG_TIMEOUT_MS


class HubController:
    """Hardware-independent control state with injected Pybricks factories."""

    def __init__(self, initial_motors, motor_factory, drivebase_factory,
                 output_fn=None, ticks_diff=None):
        self.left_motor, self.right_motor, self.collector_motor = initial_motors
        self._motor_factory = motor_factory
        self._drivebase_factory = drivebase_factory
        self._output_fn = output_fn or (lambda _line: None)
        self._ticks_diff = ticks_diff
        self.config = None
        self.drivebase = None
        self.last_control_ms = None
        self._last_control_sequence = None
        self._last_action = 0
        self._turn_active = False
        self._needs_neutral = True
        self._watchdog_latched = True
        self._collector_active = False
        self._brake_hardware()

    def _emit(self, line):
        self._output_fn(line)

    def _motors(self):
        return (self.left_motor, self.right_motor, self.collector_motor)

    def _brake_hardware(self):
        if self.drivebase is not None:
            try:
                self.drivebase.brake()
            except Exception:
                pass
        for motor in self._motors():
            if motor is not None:
                try:
                    motor.brake()
                except Exception:
                    pass

    def _brake_collector(self):
        self._collector_active = False
        if self.collector_motor is not None:
            self.collector_motor.brake()

    def _stop_all(self, require_neutral=True):
        self._turn_active = False
        self._collector_active = False
        self._brake_hardware()
        if require_neutral:
            self._needs_neutral = True

    def stop_all(self):
        """Stop drive and collector immediately; require neutral to re-arm."""
        self._stop_all(require_neutral=True)

    def center_button_stop(self):
        """Entry point for the physical PrimeHub center-button stop."""
        self.stop_all()

    def shutdown(self):
        """Final safety brake, suitable for the main loop's ``finally``."""
        self.stop_all()

    def _begin_reconfiguration(self):
        self._stop_all(require_neutral=True)
        self.drivebase = None
        self.config = None
        self.last_control_ms = None
        self._last_control_sequence = None
        self._last_action = 0
        self._watchdog_latched = True

    def _configure(self, data):
        # Every config attempt first invalidates old motion/config state,
        # including malformed values. There is no axle-track fallback.
        self._begin_reconfiguration()
        config = decode_config(data)
        if config is None:
            self._emit("CONFIG_ERROR")
            return
        try:
            motors = self._motor_factory(config["direction_flags"])
            left, right, collector = motors
        except Exception:
            self._emit("CONFIG_ERROR")
            return
        self.left_motor, self.right_motor, self.collector_motor = left, right, collector
        try:
            drivebase = self._drivebase_factory(left, right, config)
        except Exception:
            self._brake_hardware()
            self._emit("CONFIG_ERROR")
            return
        self.drivebase = drivebase
        self.config = config
        self._emit("CONFIG_OK")

    def _set_collector(self, enabled):
        if enabled:
            # Use the configured motor's own supported maximum, not a guessed
            # fixed speed. Positive speed is CLOCKWISE unless direction bit 2
            # flips the E motor at construction time.
            speed = self.collector_motor.control.limits()[0]
            self.collector_motor.run(speed)
            self._collector_active = True
        else:
            self._brake_collector()

    def _turn_is_done(self):
        if not self._turn_active or self.drivebase is None:
            return True
        done = getattr(self.drivebase, "done", None)
        if done is None:
            return False
        return bool(done())

    def _finish_turn_if_done(self):
        if self._turn_active and self._turn_is_done():
            self._turn_active = False
            self._emit("TURN_DONE")

    def _handle_control(self, sequence, data, now_ms):
        control = decode_control(data)
        if control is None:
            return
        # Same sequence means a duplicate/replayed TYPE 2 frame. It neither
        # refreshes the deadman nor repeats a one-shot turn action.
        if sequence == self._last_control_sequence:
            return
        # A packet arriving after the 600 ms gap must not conceal the timeout.
        # Latch and brake before recording its timestamp; only a neutral/off
        # frame can clear this latch in the re-arm logic below.
        if (not self._watchdog_latched
                and watchdog_expired(self.last_control_ms, now_ms,
                                     self._ticks_diff)):
            self._stop_all(require_neutral=True)
            self._watchdog_latched = True
            self._emit("INPUT_LOST")
        self._last_control_sequence = sequence
        self.last_control_ms = now_ms
        self._watchdog_latched = False

        throttle = axis_to_signed(control["throttle"])
        steering = axis_to_signed(control["steering"])
        neutral_sticks = throttle == 0 and steering == 0
        action = control["action"]
        previous_action = self._last_action
        action_edge = action in (1, 2) and action != previous_action
        stop_edge = action == 3 and previous_action != 3
        self._last_action = action

        # A valid configuration, center-button stop, stop-all, or expired
        # watchdog requires a fresh neutral/off frame before motion resumes.
        # Action 3 is also a valid explicit safe re-arm frame, but remains a
        # stop command and cannot move the robot on that same frame.
        if self._needs_neutral:
            safe_rearm = (neutral_sticks and control["collector"] == 0
                          and action in (0, 3))
            if safe_rearm:
                self._stop_all(require_neutral=False)
                self._needs_neutral = False
                if action == 3 and stop_edge:
                    self._emit("STOPPED")
            else:
                # Stale moving/collector-on frames refresh transport liveness,
                # but cannot clear the safety latch or restart any motor.
                self._stop_all(require_neutral=True)
            return

        if action == 3:
            self.stop_all()
            if stop_edge:
                self._emit("STOPPED")
            return

        if self.drivebase is None or self.config is None:
            return

        self._finish_turn_if_done()

        if not neutral_sticks:
            if self._turn_active:
                # A manual joystick override cancels an in-progress turn.
                self.drivebase.brake()
                self._turn_active = False
            speed = throttle * self.config["max_drive_speed"] / 100.0
            turn_rate = steering * self.config["max_turn_rate"] / 100.0
            self.drivebase.drive(speed, turn_rate)
        elif action_edge:
            # Turns are accepted only with both sticks neutral, and not while
            # another nonblocking turn is still running.
            if not self._turn_active:
                angle = -90 if action == 1 else 90
                self.drivebase.turn(angle, wait=False)
                self._turn_active = True
                self._emit("TURN_LEFT" if action == 1 else "TURN_RIGHT")
        elif not self._turn_active:
            self.drivebase.brake()

        self._set_collector(control["collector"] == 1)

    def handle_frame(self, frame, now_ms):
        """Handle one parser-produced (type, sequence, data) tuple."""
        frame_type, sequence, data = frame
        if frame_type == 1:
            self._configure(data)
        elif frame_type == 2:
            if self.config is not None:
                self._handle_control(sequence, data, now_ms)

    def tick_watchdog(self, now_ms):
        """Poll turn completion and brake/latch once on stale valid control."""
        if not watchdog_expired(self.last_control_ms, now_ms, self._ticks_diff):
            self._finish_turn_if_done()
            return False
        if not self._watchdog_latched:
            self._stop_all(require_neutral=True)
            self._watchdog_latched = True
            self._emit("INPUT_LOST")
        return True


def _emit_stdout(line):
    import sys

    sys.stdout.write(line + "\n")
    try:
        sys.stdout.flush()
    except Exception:
        pass


def _run_pybricks():
    """Construct real PrimeHub devices and run the nonblocking stdin loop."""
    import sys
    import time
    try:
        import uselect
    except ImportError:
        import select as uselect

    from pybricks.hubs import PrimeHub
    from pybricks.parameters import Button, Direction, Port
    from pybricks.pupdevices import Motor
    from pybricks.robotics import DriveBase
    from pybricks.tools import wait

    hub = PrimeHub()

    def make_motors(direction_flags):
        left_direction = (Direction.CLOCKWISE if direction_flags & 0x01
                          else Direction.COUNTERCLOCKWISE)
        right_direction = (Direction.COUNTERCLOCKWISE if direction_flags & 0x02
                           else Direction.CLOCKWISE)
        collector_direction = (Direction.COUNTERCLOCKWISE if direction_flags & 0x04
                               else Direction.CLOCKWISE)
        return (
            Motor(Port.A, left_direction),
            Motor(Port.B, right_direction),
            Motor(Port.E, collector_direction),
        )

    def make_drivebase(left, right, config):
        diameter, track = geometry_for_track(config["axle_track_mm"])
        drivebase = DriveBase(left, right, wheel_diameter=diameter,
                              axle_track=track)
        drivebase.settings(straight_speed=config["max_drive_speed"],
                           turn_rate=config["max_turn_rate"])
        # Gyro-based turns assume the hub is mounted flat in its default
        # orientation on a level surface; see HUB_NOTES.md.
        drivebase.use_gyro(True)
        return drivebase

    default_motors = make_motors(0)
    controller = HubController(
        default_motors,
        motor_factory=make_motors,
        drivebase_factory=make_drivebase,
        output_fn=_emit_stdout,
        ticks_diff=time.ticks_diff,
    )

    poller = uselect.poll()
    poller.register(sys.stdin, uselect.POLLIN)
    parser = FrameParser()
    center_was_down = False

    try:
        _emit_stdout("SPIKE_READY")
        while True:
            center_down = Button.CENTER in hub.buttons.pressed()
            if center_down and not center_was_down:
                controller.center_button_stop()
            center_was_down = center_down

            # Bounded drain: poll before every one-byte read. Never request a
            # complete 12-byte frame from stdin, as BLE writes can be partial.
            for _ in range(MAX_DRAIN_BYTES_PER_LOOP):
                if not poller.poll(0):
                    break
                byte = sys.stdin.read(1)
                if byte is None or byte == "" or byte == b"":
                    break
                for frame in parser.feed(byte):
                    controller.handle_frame(frame, time.ticks_ms())

            controller.tick_watchdog(time.ticks_ms())
            wait(10)
    finally:
        controller.shutdown()


if __name__ == "__main__":
    _run_pybricks()
