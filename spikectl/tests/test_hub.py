import unittest

from public.spike_touch_remote import (
    FrameParser,
    HubController,
    WHEEL_DIAMETER_MM,
    WHEEL_RADIUS_MM,
    axis_to_signed,
    decode_config,
    decode_control,
    geometry_for_track,
    watchdog_expired,
)


def make_frame(frame_type, sequence, data):
    body = bytearray([0xA5, 0x5A, frame_type, sequence])
    body.extend(data)
    body.append(sum(body) & 0xFF)
    return bytes(body)


def config_payload(track=120, drive=300, turn=120, flags=0):
    return bytes((track & 0xFF, track >> 8,
                  drive & 0xFF, drive >> 8,
                  turn & 0xFF, turn >> 8, flags))


def control_payload(throttle=100, steering=100, collector=0, action=0,
                    reserved=(0, 0, 0)):
    return bytes((throttle, steering, collector, action) + tuple(reserved))


class FakeMotorControl:
    def limits(self):
        return (777, 999, 1000)


class FakeMotor:
    def __init__(self, port):
        self.port = port
        self.control = FakeMotorControl()
        self.brake_calls = 0
        self.run_speeds = []

    def brake(self):
        self.brake_calls += 1

    def run(self, speed):
        self.run_speeds.append(speed)


class FakeDriveBase:
    def __init__(self):
        self.brake_calls = 0
        self.drive_calls = []
        self.turn_calls = []
        self.is_done = False

    def brake(self):
        self.brake_calls += 1

    def drive(self, speed, turn_rate):
        self.drive_calls.append((speed, turn_rate))

    def turn(self, angle, wait=False):
        self.turn_calls.append((angle, wait))
        self.is_done = False

    def done(self):
        return self.is_done


class HubControllerTests(unittest.TestCase):
    def setUp(self):
        self.output = []
        self.created_motors = []
        self.created_drivebases = []

        def motor_factory(flags):
            motors = tuple(FakeMotor(port) for port in ("A", "B", "E"))
            self.created_motors.append((flags, motors))
            return motors

        def drivebase_factory(left, right, config):
            db = FakeDriveBase()
            db.received_config = config
            self.created_drivebases.append(db)
            return db

        self.controller = HubController(
            (FakeMotor("A0"), FakeMotor("B0"), FakeMotor("E0")),
            motor_factory,
            drivebase_factory,
            output_fn=self.output.append,
        )

    def configure(self, now=0, payload=None):
        self.controller.handle_frame(
            (1, 0, payload if payload is not None else config_payload()), now
        )

    def send(self, sequence, now, throttle=100, steering=100,
             collector=0, action=0, reserved=(0, 0, 0)):
        self.controller.handle_frame(
            (2, sequence, control_payload(throttle, steering, collector,
                                          action, reserved)),
            now,
        )

    def arm(self, now=100):
        self.send(0, now)


class ProtocolTests(unittest.TestCase):
    def test_partial_frames_and_ble_prefix_are_incremental(self):
        parser = FrameParser()
        raw = make_frame(2, 37, control_payload(125, 75, 1, 0))
        self.assertEqual(parser.feed(b"\x06" + raw[:5]), [])
        self.assertEqual(parser.feed(raw[5:10]), [])
        frames = parser.feed(raw[10:])
        self.assertEqual(frames, [(2, 37, control_payload(125, 75, 1, 0))])

    def test_bad_checksum_is_rejected_and_parser_resynchronizes(self):
        parser = FrameParser()
        bad = bytearray(make_frame(2, 4, control_payload()))
        bad[-1] ^= 0x01
        valid = make_frame(2, 5, control_payload(103, 100))
        frames = parser.feed(bytes(bad) + b"\x06" + valid)
        self.assertEqual(frames, [(2, 5, control_payload(103, 100))])

    def test_config_validation_and_little_endian_fields(self):
        decoded = decode_config(config_payload(500, 1000, 360, 7))
        self.assertEqual(decoded, {
            "axle_track_mm": 500,
            "max_drive_speed": 1000,
            "max_turn_rate": 360,
            "direction_flags": 7,
        })
        self.assertIsNone(decode_config(config_payload(track=49)))
        self.assertIsNone(decode_config(config_payload(drive=49)))
        self.assertIsNone(decode_config(config_payload(turn=29)))
        self.assertIsNone(decode_config(config_payload(turn=361)))
        self.assertIsNone(decode_config(config_payload(flags=8)))
        self.assertIsNone(decode_config(b"\x00" * 6))

    def test_geometry_has_requested_radius_and_diameter_no_track_guess(self):
        self.assertAlmostEqual(WHEEL_RADIUS_MM, 61.6)
        self.assertAlmostEqual(WHEEL_DIAMETER_MM, 123.2)
        self.assertEqual(geometry_for_track(137), (123.2, 137))

    def test_control_validation_and_deadzone(self):
        self.assertEqual(decode_control(control_payload(200, 0, 1, 3))["action"], 3)
        self.assertIsNone(decode_control(control_payload(201, 100)))
        self.assertIsNone(decode_control(control_payload(100, 100, 2)))
        self.assertIsNone(decode_control(control_payload(100, 100, 0, 4)))
        self.assertIsNone(decode_control(control_payload(100, 100, reserved=(1, 0, 0))))
        self.assertEqual([axis_to_signed(v) for v in (96, 97, 100, 103, 104)],
                         [-4, 0, 0, 0, 4])

    def test_watchdog_is_based_on_fresh_control_and_600ms(self):
        self.assertTrue(watchdog_expired(None, 0))
        self.assertFalse(watchdog_expired(100, 699))
        self.assertTrue(watchdog_expired(100, 700))
        # Supports MicroPython ticks wrap via the supplied ticks_diff callback.
        self.assertTrue(watchdog_expired(990, 590,
                                         lambda now, then: (now - then) % 1000))


class MotionSafetyTests(HubControllerTests):
    def test_turn_is_edge_triggered_and_neutral_heartbeat_does_not_cancel(self):
        self.configure()
        self.arm()
        db = self.created_drivebases[-1]
        self.send(1, 200, action=1)
        self.assertEqual(db.turn_calls, [(-90, False)])
        brake_count = db.brake_calls
        # A new heartbeat with the held button must not retrigger the turn.
        self.send(2, 300, action=1)
        self.assertEqual(db.turn_calls, [(-90, False)])
        # A neutral normal heartbeat leaves an unfinished turn in progress.
        self.send(3, 400, action=0)
        self.assertEqual(db.brake_calls, brake_count)
        self.assertEqual(db.drive_calls, [])

    def test_right_turn_is_positive_90_and_held_button_does_not_repeat(self):
        self.configure()
        self.arm()
        db = self.created_drivebases[-1]
        self.send(1, 200, action=2)
        self.send(2, 300, action=2)
        self.assertEqual(db.turn_calls, [(90, False)])

    def test_non_neutral_joystick_cancels_turn_and_takes_over(self):
        self.configure()
        self.arm()
        db = self.created_drivebases[-1]
        self.send(1, 200, action=1)
        self.assertEqual(len(db.turn_calls), 1)
        self.send(2, 300, throttle=150, steering=100, action=0)
        self.assertFalse(self.controller._turn_active)
        self.assertEqual(db.drive_calls[-1], (150.0, 0.0))
        self.assertGreaterEqual(db.brake_calls, 1)

    def test_watchdog_brakes_drive_and_collector_after_600ms(self):
        self.configure()
        self.arm(now=100)
        db = self.created_drivebases[-1]
        collector = self.controller.collector_motor
        self.send(1, 200, collector=1)
        self.assertEqual(collector.run_speeds, [777])
        before = db.brake_calls
        self.assertFalse(self.controller.tick_watchdog(799))  # 599 ms
        self.assertTrue(self.controller.tick_watchdog(800))   # 600 ms
        self.assertGreater(db.brake_calls, before)
        self.assertGreater(collector.brake_calls, 0)

    def test_late_moving_frame_cannot_mask_timeout_before_watchdog_tick(self):
        self.configure()
        self.arm(now=100)
        db = self.created_drivebases[-1]
        self.send(1, 200, throttle=150)
        drive_count = len(db.drive_calls)

        # Simulate the next stdin bytes being processed before the main-loop
        # watchdog poll: the control handler itself must catch the 600 ms gap.
        self.send(2, 801, throttle=170)
        self.assertTrue(self.controller._needs_neutral)
        self.assertEqual(len(db.drive_calls), drive_count)
        self.assertIn("INPUT_LOST", self.output)

    def test_timeout_latch_blocks_stale_motion_and_collector_until_safe_resume(self):
        self.configure()
        self.arm(now=100)
        db = self.created_drivebases[-1]
        self.send(1, 200, throttle=150)
        self.assertTrue(db.drive_calls)
        self.assertTrue(self.controller.tick_watchdog(800))
        drive_count = len(db.drive_calls)
        collector = self.controller.collector_motor

        # Fresh but unsafe data keeps the deadman latched and cannot restart E.
        self.send(2, 810, throttle=160, collector=1)
        self.send(3, 820, collector=1)
        self.assertTrue(self.controller._needs_neutral)
        self.assertEqual(len(db.drive_calls), drive_count)
        self.assertEqual(collector.run_speeds, [])

        # Neutral, collector-off action 0 re-arms, but does not move on itself.
        self.send(4, 830)
        self.assertFalse(self.controller._needs_neutral)
        self.assertEqual(len(db.drive_calls), drive_count)
        self.send(5, 840, throttle=150)
        self.assertEqual(len(db.drive_calls), drive_count + 1)
        self.assertIn("INPUT_LOST", self.output)

    def test_neutral_action3_can_rearm_and_emits_stopped_once(self):
        self.configure()
        self.arm()
        db = self.created_drivebases[-1]
        self.send(1, 200, throttle=150)
        self.send(2, 300, action=3)
        self.assertTrue(self.controller._needs_neutral)
        self.assertIn("STOPPED", self.output)
        drive_count = len(db.drive_calls)
        self.send(3, 400, action=3)
        self.assertFalse(self.controller._needs_neutral)
        self.assertEqual(len(db.drive_calls), drive_count)
        self.assertEqual(self.output.count("STOPPED"), 1)
        self.send(4, 500, throttle=150, action=0)
        self.assertEqual(len(db.drive_calls), drive_count + 1)

    def test_turn_start_and_completion_events_are_sparse(self):
        self.configure()
        self.arm()
        db = self.created_drivebases[-1]
        self.send(1, 200, action=1)
        self.assertEqual(self.output.count("TURN_LEFT"), 1)
        db.is_done = True
        self.controller.tick_watchdog(250)
        self.assertEqual(self.output.count("TURN_DONE"), 1)

    def test_partial_bad_and_duplicate_control_do_not_feed_watchdog(self):
        self.configure()
        self.arm(now=100)
        parser = FrameParser()
        incomplete = make_frame(2, 1, control_payload(100, 100))[:8]
        self.assertEqual(parser.feed(incomplete), [])
        # Same sequence is a replay, not a fresh heartbeat.
        self.send(0, 650)
        self.assertEqual(self.controller.last_control_ms, 100)
        self.assertTrue(self.controller.tick_watchdog(700))

    def test_reconfiguration_invalidates_old_drivebase_and_emits_error(self):
        self.configure()
        old_db = self.controller.drivebase
        old_brakes = old_db.brake_calls
        self.configure(now=10, payload=config_payload(track=40))
        self.assertIsNone(self.controller.config)
        self.assertIsNone(self.controller.drivebase)
        self.assertGreater(old_db.brake_calls, old_brakes)
        self.assertEqual(self.output[-1], "CONFIG_ERROR")

    def test_final_shutdown_brakes_drive_and_collector(self):
        self.configure()
        self.arm()
        self.send(1, 200, collector=1)
        db = self.created_drivebases[-1]
        motors = (self.controller.left_motor, self.controller.right_motor,
                  self.controller.collector_motor)
        before = [motor.brake_calls for motor in motors]
        db_before = db.brake_calls
        self.controller.shutdown()
        self.assertGreater(db.brake_calls, db_before)
        self.assertTrue(all(m.brake_calls > old for m, old in zip(motors, before)))

    def test_configuration_waits_for_neutral_and_never_uses_guessed_track(self):
        self.configure(payload=config_payload(track=184))
        db = self.created_drivebases[-1]
        self.send(0, 100, throttle=150)
        self.assertEqual(db.drive_calls, [])
        self.assertEqual(db.received_config["axle_track_mm"], 184)
        self.send(1, 200)  # neutral frame arms the controller
        self.send(2, 300, throttle=150)
        self.assertEqual(db.drive_calls[-1], (150.0, 0.0))


if __name__ == "__main__":
    unittest.main()
