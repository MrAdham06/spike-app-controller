# SPIKE Touch Remote

An Android-tablet touchscreen remote for your LEGO SPIKE Prime running Pybricks. It runs directly in Chrome; it is not an APK and does not pretend to be an Xbox controller.

## Use it with your robot

1. Download `public/spike_touch_remote.py`. Open [Pybricks Code](https://code.pybricks.com), import that file, and download/run it on your hub once. Stop the program, then disconnect Pybricks Code. Keep the hub powered on and idle.
2. Use the project's **Publish** button to obtain an HTTPS website address. Open that address directly in **Chrome on your Android tablet**, not an embedded Preview or another app's browser. Enable Bluetooth.
3. Open **Robot setup** and enter the axle track in millimeters: the distance between the centers of the left and right wheels. The app does not invent this measurement. Start with the default 400 mm/s drive speed and 150 degrees/s turn rate, or reduce them for your first test.
4. Tap **Connect hub**, choose your Pybricks hub, and wait for the ready message. The app starts the downloaded program and sends the setup settings.

The left stick drives forward/reverse. The right stick turns left/right. **Start collector** runs port E at the motor's maximum configured speed; tap it again to stop. **L1** turns 90 degrees left and **R1** turns 90 degrees right. Center both sticks before a button turn. Moving either stick takes over from that turn.

**STOP ALL** brakes the drive and collector and locks touch controls. Tap **Resume** to unlock; the collector remains off. The hub brakes the drive and collector after 600 ms without a fresh valid control packet. It does not rearm from a stale motion packet; a neutral, collector-off packet is required. Leaving/backgrounding the controller stops its program where BLE is available, and the hub watchdog covers a lost link.

## Your drive setup

The assumed motor ports are **A = left drive**, **B = right drive**, **E = collector**. The default motor directions are A counterclockwise and B clockwise; reverse the relevant motor in Robot setup if a lifted-wheel test shows it moving the wrong way. A gear mesh can reverse the output direction, so verify this before putting the robot on the ground.

No `gears` list is used. Your 88 mm wheels have a 44 mm radius; multiplying that by 1.4 gives 61.6 mm effective radius. DriveBase therefore uses an effective diameter of **123.2 mm**. Axle track is still your actual measured wheel-center spacing.

The 90-degree turns use the hub gyro. Mount the SPIKE Prime hub flat in its default top/front orientation. For another mounting orientation, change the `PrimeHub()` orientation parameters in the Python code. Wheel slip, mounting and chassis geometry can affect actual turns, so check them on the robot.

## If connection fails

If the hub does not appear, stop its program and disconnect any other app, including Pybricks Code. If the remote reports no ready signal, make sure the matching Python file is downloaded and motors A, B and E are plugged in. The old `BLELib/myble.py` community library is for legacy LEGO firmware and is not needed here. See the in-app **How to connect** panel for the same instructions.

## Developer handoff

Source lives in `src/` for the browser remote, `public/spike_touch_remote.py` for the hub, and `tests/` for deterministic protocol and hub-stub tests. `PROTOCOL.md` documents the matching binary frames and links to official Pybricks/Chrome references. The project uses Vite and pnpm 11.25.0. Run `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm test`, `python3 -m unittest discover -s tests -p 'test_hub.py'`, and `pnpm build`.

The browser build and deterministic tests do not prove a physical tablet-to-hub connection. No APK was built, no robot is attached to this sandbox, and real BLE latency, motor directions and gyro turns still need an on-robot check. Lift the wheels for the first test and keep the hub's stop button accessible.

Orbitron is bundled under its SIL Open Font License in `public/fonts/OFL.txt`. Controller code is original; the public community example was inspected for context but not copied into this project.
