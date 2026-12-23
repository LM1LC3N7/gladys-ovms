# TODO — OVMS v1

Handoff document: what is done, what was decided, what comes next.

## Status

- [x] **Milestone 1 — core** (2026-12-23): read-only vehicles from the OVMS v3
      metrics on the broker of the user, Discovery, freshness, rounded position
      option, topic prefix, refused credentials, MQTT 5 with 3.1.1 fallback,
      packet guard, "Test the connection", docs en/fr. Tested on fake brokers
      and the SDK's fake Gladys (virtual clock, plus a real-clock test).
- [ ] **Milestone 2 — real module**: run against a real module (or
      `mosquitto_sub -v` dumps from testers, or a module in its DEMO vehicle);
      check the order of `v.t.pressure`, which metrics each model gives, the
      sign of `v.b.power`, how often a parked car sends.
- [ ] **Milestone 3 — more**: per-model metrics, trip values, a distance from
      home (needs the `location` permission), alerts.
- [ ] **Milestone 4 — first release**: Release workflow, topic, GHCR public.

## Decisions

- Version 0.1.0 set by hand (package.json, lock, manifest, docker_image).
- MQTT, not the local HTTP of the module: the latter needs an admin session or
  an API that also runs commands, and the module is only at home sometimes.
  Never `api.openvehicles.com`. No contact nor indemnity clause was found in
  the licence (MIT) or the documentation.
- Read only: nothing is published on the broker, tests check it on the fake
  client and on a real socket. Nothing wakes the vehicle.
- One subscription per metric, never `#`: the VIN, `v.p.location`, the speed
  and the notifications never reach the integration; the position only with
  its option (off by default, 3 decimals, 0,0 refused).
- Identity: HMAC of the topic base (user + vehicle id, often the plate) with a
  random salt of `/data`, saved before any connection. `/data` unreadable or
  not writable: no connection, tried again every 10 s without end, never
  written over. A corrupt file gives a new salt: the vehicles are offered again
  as new devices (documented).
- Freshness: OVMS retains its metrics without a date. A retained value is never
  sent, even dated: it only builds the device. A live value is sent; for a
  device created later, dated at its reception.
- Limit of it: a bridge between brokers relays a retained value to an existing
  subscription with the retain flag cleared (MQTT rule), so it looks live.
  "Retain as published" would not help: OVMS publishes its live values retained
  too. Ignoring metrics after a "no" would be incomplete (the order of the replay
  is not guaranteed). So: said in the docs, and the bridge no longer advised.
- User left empty in the module: it publishes on `ovms//<vehicle id>/`, covered
  by `ovms/+/+/` and read. An empty vehicle id still needs the prefix typed.
- Online = a live metric less than 60 min ago (the module sends everything
  every 20 min by default, `updatetime.sendall`). `s.v3.connected` = `no` (Last
  Will) or the broker lost: offline. `yes` changes nothing (it is retained too). After a start, up
  to 20 min "unreachable": accepted rather than claiming a state unproven.
- Refusals: a clear one stops for good (new credentials or the button), marked
  by two bytes in `/data`, erased at the first success; compared exactly in
  memory, so other credentials are always tried in the same process. After a
  restart, 1 chance in 65,536 that other credentials are taken for them.
- CONNECT closed or unanswered twice with credentials: 15 min, 1 h, 6 h, 24 h,
  kept in `/data`. That pause is not tied to the credentials after a restart:
  the button is the way out.
- Zero = "unknown" for the battery health, 12 V voltage, charge limit and
  tyres (the default value of these metrics); a battery at 0 % is real.
- Counters (odometer, grid energy) never go down; deleting the feature or the
  device starts them over.
- Charging states: heating, prepare, timerwait -> EV_CONNECTED; stopped ->
  PAUSED_BY_VEHICLE; done -> IDLE.
- Logo: the official one (57 x 57 PNG of the Open Vehicles site), unmodified,
  with the trademark mention; no rule against it was found.
- Workflows of the template left as they are.
