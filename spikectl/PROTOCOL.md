# SPIKE Touch Remote protocol

The tablet is the BLE central and the Pybricks SPIKE Prime hub is the peripheral. This project uses the Pybricks service `c5f50001-8280-46da-89f4-6d8051e4aeef` and command/event characteristic `c5f50002-8280-46da-89f4-6d8051e4aeef`. GATT writes use responses and are sequential. Opcode `01` starts the downloaded program; opcode `00` stops it. For stdin data, prefix the frame with `06`. These operations follow the official Pybricks BLE profile.[1] [2]

The application payload is a fixed 12-byte frame: `A5 5A type sequence data[7] checksum`. The checksum is the sum of the first 11 bytes modulo 256. The complete BLE write is 13 bytes, below the default ATT payload size. Type 1 configuration data holds three unsigned 16-bit little-endian integers: axle track in mm, drive speed in mm/s, and turn rate in degrees/s. The final data byte holds direction flags: bit 0 flips motor A, bit 1 flips motor B, and bit 2 flips motor E.

Type 2 control data holds throttle, steering, collector state, action, and three reserved zero bytes. Throttle and steering range from 0 to 200; 100 is neutral, positive throttle drives forward, and positive steering turns right. Collector is 0 or 1. Action is 0 for normal driving, 1 for one 90-degree left turn, 2 for one 90-degree right turn, or 3 for stop all. The sequence prevents a duplicate action frame from retriggering a turn. Both joysticks must be neutral to start a turn. A manual joystick command cancels an ongoing turn; neutral heartbeats do not.

The hub emits `SPIKE_READY\n` at startup and `CONFIG_OK\n` after applying valid settings. Invalid configuration emits `CONFIG_ERROR\n`. The client only begins control writes after this handshake. BLE stdout notifications start with opcode `01`, which the client strips before collecting lines. Controls are sent every 100 ms when the page is active, with at most one GATT write in flight. The hub checks input without blocking on partial frames and stops drive and collector after 600 ms without a valid fresh control frame. Timeout requires a neutral, collector-off packet before rearming.

The 88 mm wheels have radius 44 mm. The requested multiplier produces effective radius `44 × 1.4 = 61.6 mm` and effective DriveBase wheel diameter `123.2 mm`. Neither motor constructor uses `gears`. Axle track must be measured between wheel centers; it is not multiplied. DriveBase speed is mm/s and positive turn rate means right.[3] The collector uses the maximum configured speed returned by `Motor.control.limits()[0]`, in degrees/s.[4] Actual mechanical speed remains dependent on motor type, battery and load.

Chrome on Android supports the Web Bluetooth operations used here, but the controller must be opened directly at a secure HTTPS origin. Embedded Preview and in-app browsers may not grant Bluetooth access.[5] This is a web controller, not an Android APK. There has been no physical tablet/hub test in this sandbox.

## References

[1]: https://docs.pybricks.com/projects/pybricksdev/en/latest/api/ble/pybricks.html "Pybricks BLE command and event API"
[2]: https://pybricks.com/projects/tutorials/wireless/hub-to-device/pc-communication/ "Pybricks hub-to-PC stdin and stdout tutorial"
[3]: https://docs.pybricks.com/en/stable/robotics.html "Pybricks DriveBase geometry and control"
[4]: https://docs.pybricks.com/en/stable/pupdevices/motor.html "Pybricks motor speed and control limits"
[5]: https://developer.chrome.com/docs/capabilities/bluetooth "Chrome Web Bluetooth capabilities"
