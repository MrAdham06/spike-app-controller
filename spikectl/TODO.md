# TODO — SPIKE Touch Remote

## Pybricks BLE connection and mobile control surface — open
- The app connects to a LEGO SPIKE Prime hub running Pybricks over the Pybricks BLE service from Android Chrome, using a user-initiated device chooser.
- The UI uses a left virtual joystick for forward and reverse driving and a right virtual joystick for left and right steering.
- A touch button starts and stops the collector connected to port E, and the hub code runs that motor at its maximum supported speed while enabled.
- L1 commands one 90-degree left turn and R1 commands one 90-degree right turn; holding a button must not retrigger repeated turns.
- The drive and collector stop when fresh control input is lost, and controls return to a safe neutral state on disconnect.
- The visual direction is Midnight Arcade: dark purple surfaces, luminous teal accents, Orbitron-style technical display typography, and clear joystick/button feedback.

## Matching hub program and geometry — open
- Provide matching Pybricks text code for a PrimeHub, drive motors A and B, and collector motor E.
- Apply the requested 1.4 multiplier to the 44 mm wheel radius, giving 61.6 mm effective radius and 123.2 mm DriveBase wheel diameter; do not use a `gears` list.
- Make the axle-track measurement configurable and require a valid value before driving.
- The phone app and hub program use a documented, matching BLE command frame and start-up configuration frame.

## Setup and use instructions — open
- Explain how to install the hub code using Pybricks Code, disconnect Pybricks Code, open the controller on Android Chrome over HTTPS, grant BLE access, and connect to the hub.
- State that this is a browser-based Android controller rather than an APK, and that the axle track is the wheel-center-to-wheel-center distance.
- Do not claim a tablet connection or physical-robot test unless it is actually performed.
