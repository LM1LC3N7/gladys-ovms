# Third-party notices

This integration is licensed under the Apache License 2.0 (see `LICENSE`).

## Open Vehicle Monitoring System (not included)

<https://github.com/openvehicles/Open-Vehicle-Monitoring-System-3>, the
firmware of the OVMS module, is licensed under the MIT License
(Copyright (c) 2011-2022 Open Vehicles). No part of it is included here: the integration reads,
as any MQTT client does, the metrics a module publishes on the broker of the
user. Their names, units and meanings come from its documentation
(<https://docs.openvehicles.com>) and were checked in its source code.

`assets/logo.png`, also shown on `cover.png`, is the Open Vehicles logo, taken
unmodified from the official site; it only identifies the product. It is not
part of the Docker image.

## Runtime dependencies (npm)

Installed by `npm ci` into the image, not modified, each under its own
licence file in `node_modules`:

- `@gladysassistant/integration-sdk` (Apache-2.0), the Gladys SDK;
- `mqtt` (mqtt.js, MIT, <https://github.com/mqttjs/MQTT.js>), the MQTT client,
  and its dependencies (MIT, ISC, BSD and Apache-2.0 licences, listed by
  `npm ls --omit=dev --all`).

## Gladys-testkit (tests only)

`test/helpers/clock.js` is a copy of `src/clock.mjs` of gladys-testkit
(Apache-2.0, the same author as this integration), and
`test/fixtures/device.crt` / `test/fixtures/device.key` (a self-signed test
certificate and its key, for the TLS test of `test/transport.test.js`) are
copies of its `certs/device.crt` / `certs/device.key`. None of them is part of
the image.

OVMS, Open Vehicles and their logo are trademarks of their respective owner. This integration is unofficial and is not affiliated with, endorsed or sponsored by the Open Vehicles project.
