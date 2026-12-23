# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.1] - 2026-12-23

### Added

- Electric vehicles read from their OVMS v3 module over the MQTT broker of the
  user (read only, never tested with a real car): battery level, health,
  temperature, voltage and power, ranges, 12 V battery, charging state, power,
  current, voltage, energy, limit and remaining time, cabin and outside
  temperatures, climate, odometer, lock, doors, hood, trunk, charge port and
  tyre pressures. Only what the module gives is offered.
- The position rounded to about 100 m, off by default and not asked of the
  broker when off; turning it off erases the value shown.
- Values kept by the broker, of an unknown age, are not sent: they only tell
  the features of the vehicle. A bridge between brokers defeats this (see the
  guide).
- Default topics of OVMS (with or without a user) or its own topic prefix; at most 20 vehicles. The
  vehicle id, the user name and the VIN are never shown.
- Refused credentials are not sent again until they change or the button is
  pressed; messages bounded before they are read; MQTT 3.1.1 fallback.
- "Test the connection" button.
- User guides in English and French.

[Unreleased]: https://github.com/LM1LC3N7/gladys-ovms/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/LM1LC3N7/gladys-ovms/releases/tag/v0.1.1
