# gladys-ovms

[Gladys Assistant](https://gladysassistant.com) external integration for the
**OVMS** module (Open Vehicle Monitoring System, v3), over the **MQTT broker
of the user** the module publishes to: battery, range, charge, temperatures,
doors, lock, tyre pressures, odometer and, when allowed, the position rounded
to about 100 m. **Read only. Never tested with a real car. Unofficial, not
affiliated with the Open Vehicles project.**

User documentation: [docs/en.md](docs/en.md) · [docs/fr.md](docs/fr.md).

## How it works

```
Gladys ⇄ SDK ⇄ src/handlers.js ⇄ src/app.js (OvmsApp)
                                  ├─ src/mqtt.js       mqtt.js client over a guarded socket (packets bounded)
                                  ├─ src/car.js        OVMS metrics -> features, strict parsers (pure)
                                  ├─ src/identity.js   salted ids, two-byte mark of refused credentials
                                  ├─ src/store.js      /data: salt, mark, pause (no secret)
                                  └─ src/publisher.js  states within 250/min, measurements 10 s apart
```

- **Reads**: subscribes metric by metric to
  `ovms/<user>/<vehicle id>/metric/...` (or under the prefix typed), never to
  `#`, never publishes. The vehicle is not contacted: the module sends when it
  wants to.
- **Devices**: `ext:<selector>:vehicle:<12 hex>`, a salted hash of the topic
  base (the vehicle id is often the plate); features `<device>:<key>` (keys in
  `src/car.js`, frozen); only the features seen; a created device never loses
  a feature.
- **Freshness**: OVMS retains its metrics without a date. A retained value
  only builds the device: it is never sent as a value. Live ones are. A bridge
  between brokers relays retained values as live ones, and nothing tells them
  apart: connect to the broker the module publishes on.
- **Privacy**: the VIN, the place name and the speed are never subscribed to;
  the position only with the option, rounded to 3 decimals.
- **Failures**: refused credentials stop the client until new ones or the
  button; a connection closed twice without an answer waits 15 min, 1 h, 6 h,
  24 h; an unreachable broker is tried every 10 s, then every minute.

## Development

```bash
npm install
npm test                                        # node --test, no network but localhost
npm run lint && npm run format:check
npm run audit                                   # npm audit --omit=dev
node scripts/cover.mjs cover.png                # cover.png without the logo, plain Node
memcap node scripts/mutants.mjs                 # mutation check of the guards
npx github:GladysAssistant/integration-store .  # store admission checks
```

The broker of the tests is a fake mqtt.js client (`test/helpers/fakeMqtt.js`)
or a small local one (`test/helpers/broker.js`), Gladys is the SDK's fake, the
clock is virtual (`test/helpers/clock.js`) except in `test/realclock.test.js`
and `test/transport.test.js`.

## Releasing

**Actions → Release → Run workflow** (patch / minor / major): bumps the
version in `package.json` and the manifest, rolls `CHANGELOG.md`, tags,
builds the multi-arch image to GHCR and publishes the GitHub Release.

## License

Apache-2.0 (`LICENSE`). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
(also shipped in the Docker image).

OVMS, Open Vehicles and their logo are trademarks of their respective owner. This integration is unofficial and is not affiliated with, endorsed or sponsored by the Open Vehicles project.
