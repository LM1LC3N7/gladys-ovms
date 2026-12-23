// -----------------------------------------------------------------------------
// A vehicle with an OVMS module, as Gladys sees it: which standard metric
// (docs.openvehicles.com, "Metrics") feeds which feature, how its payload is
// read, and the device built from the metrics seen.
//
// A module publishes `<prefix>metric/<name with / instead of .>`, the payload
// being the value in the native unit of the metric, without a unit: km, °C,
// kW, kWh, V, A, %, kPa, minutes. Every payload is checked strictly: a number
// is digits (never '' read as 0), a boolean is "yes" or "no"; a value out of
// its range or of an unexpected shape is UNKNOWN (nothing published, the last
// value stays). An empty payload means "not known by the module": unknown.
//
// Never asked for: the VIN, `v.p.location` (the name of a place), speed,
// heading, altitude, the SIM and network metrics. The position is asked for
// only when the configuration allows it, and rounded to POSITION_DECIMALS.
// -----------------------------------------------------------------------------

import {
  DEVICE_FEATURE_CATEGORIES as C,
  DEVICE_FEATURE_TYPES as T,
  DEVICE_FEATURE_UNITS as U,
} from '@gladysassistant/integration-sdk';
import { DEVICE_TYPE, POSITION_DECIMALS } from './constants.js';
import { DEVICE_NAME, FEATURE_NAMES } from './i18n.js';

/** Gladys' charging-station charging states (OCPP values, server/utils/constants.js). */
export const CHARGING = {
  CHARGING: 0,
  EV_CONNECTED: 1,
  PAUSED_BY_VEHICLE: 2,
  PAUSED_BY_CHARGER: 3,
  IDLE: 4,
};

/** `v.c.state` -> Gladys charging state. */
const CHARGING_STATES = {
  charging: CHARGING.CHARGING,
  topoff: CHARGING.CHARGING,
  heating: CHARGING.EV_CONNECTED,
  prepare: CHARGING.EV_CONNECTED,
  timerwait: CHARGING.EV_CONNECTED,
  stopped: CHARGING.PAUSED_BY_VEHICLE,
  done: CHARGING.IDLE,
};

/** A strict decimal number, with the exponent OVMS writes for the large and tiny ones. */
const NUMBER = /^-?\d{1,9}(\.\d{1,9})?(e[+-]\d{1,2})?$/;

export function strictNumber(text) {
  return NUMBER.test(text) ? Number(text) : undefined;
}

/** `positive`: 0 is what a module writes when it does not know (tyres, limit...). */
const number =
  ({ min, max, decimals = 2, factor = 1, positive = false }) =>
  (text) => {
    const read = strictNumber(text);
    if (read === undefined || (positive && read <= 0)) {
      return undefined;
    }
    const value = read * factor;
    if (value < min || value > max) {
      return undefined;
    }
    const scale = 10 ** decimals;
    const rounded = Math.round(value * scale) / scale;
    return { state: Object.is(rounded, -0) ? 0 : rounded };
  };

const boolean = (text) =>
  text === 'yes' ? { state: 1 } : text === 'no' ? { state: 0 } : undefined;

const charging = (text) =>
  Object.hasOwn(CHARGING_STATES, text) ? { state: CHARGING_STATES[text] } : undefined;

/** One wheel of `v.t.pressure`: exactly four values, front left, front right, rear left, rear right. */
const wheel = (index) => {
  const pressure = number({ min: 0, max: 15, decimals: 2, factor: 0.01, positive: true });
  return (text) => {
    const wheels = text.split(',');
    // Another count is another layout (a motorcycle, a truck): which wheel is which is not known.
    return wheels.length === 4 ? pressure(wheels[index]) : undefined;
  };
};

/** One coordinate, in degrees. */
export function coordinate(text, limit) {
  const value = strictNumber(text);
  return value === undefined || Math.abs(value) > limit ? undefined : value;
}

/** 48.8584, 2.29448 -> "48.858, 2.294" (rounded); 0, 0 is "no GPS yet". */
export function roundedPosition(lat, lon) {
  if (lat === undefined || lon === undefined || (lat === 0 && lon === 0)) {
    return undefined;
  }
  const round = (v) => {
    const r = Number(v.toFixed(POSITION_DECIMALS));
    return (Object.is(r, -0) ? 0 : r).toFixed(POSITION_DECIMALS);
  };
  return { text: `${round(lat)}, ${round(lon)}` };
}

const measurement = (category, type, unit, min, max) => ({
  category,
  type,
  unit,
  min,
  max,
  kind: 'measurement',
});
const binary = (category, type) => ({ category, type, min: 0, max: 1, kind: 'binary' });
const counter = (category, type, unit, max) => ({
  category,
  type,
  unit,
  min: 0,
  max,
  kind: 'counter',
});

const {
  ELECTRICAL_VEHICLE_BATTERY: BATTERY,
  ELECTRICAL_VEHICLE_CHARGE: CHARGE,
  ELECTRICAL_VEHICLE_CLIMATE: CLIMATE,
  ELECTRICAL_VEHICLE_STATE: STATE,
} = T;
const door = (metric) => ({
  metric,
  parse: boolean,
  ...binary(C.ELECTRICAL_VEHICLE_STATE, STATE.DOOR_OPENED),
});
const tyre = (index) => ({
  metric: 'v.t.pressure',
  parse: wheel(index),
  ...measurement(C.ELECTRICAL_VEHICLE_STATE, STATE.TIRE_PRESSURE, U.BAR, 0, 15),
});

/**
 * Feature key (frozen, part of the external id) -> the OVMS metric it reads,
 * its parser and its Gladys category/type/unit. `kind`: 'measurement'
 * (spaced), 'binary', 'text', 'enum', 'counter' (never decreasing).
 */
export const FEATURES = {
  battery_level: {
    metric: 'v.b.soc',
    parse: number({ min: 0, max: 100, decimals: 1 }),
    ...measurement(C.ELECTRICAL_VEHICLE_BATTERY, BATTERY.BATTERY_LEVEL, U.PERCENT, 0, 100),
  },
  battery_health: {
    metric: 'v.b.soh',
    parse: number({ min: 0, max: 150, decimals: 1, positive: true }),
    ...measurement(C.ELECTRICAL_VEHICLE_BATTERY, BATTERY.BATTERY_LEVEL, U.PERCENT, 0, 150),
  },
  range_estimated: {
    metric: 'v.b.range.est',
    parse: number({ min: 0, max: 2000, decimals: 1 }),
    ...measurement(C.ELECTRICAL_VEHICLE_BATTERY, BATTERY.BATTERY_RANGE_ESTIMATE, U.KM, 0, 2000),
  },
  range_ideal: {
    metric: 'v.b.range.ideal',
    parse: number({ min: 0, max: 2000, decimals: 1 }),
    ...measurement(C.ELECTRICAL_VEHICLE_BATTERY, BATTERY.BATTERY_RANGE_ESTIMATE, U.KM, 0, 2000),
  },
  battery_temperature: {
    metric: 'v.b.temp',
    parse: number({ min: -60, max: 150, decimals: 1 }),
    ...measurement(C.ELECTRICAL_VEHICLE_BATTERY, BATTERY.BATTERY_TEMPERATURE, U.CELSIUS, -60, 150),
  },
  battery_voltage: {
    metric: 'v.b.voltage',
    parse: number({ min: 0, max: 1500, decimals: 1 }),
    ...measurement(C.ELECTRICAL_VEHICLE_BATTERY, BATTERY.BATTERY_VOLTAGE, U.VOLT, 0, 1500),
  },
  battery_power: {
    // Output is positive (driving), input negative (charging, braking).
    metric: 'v.b.power',
    parse: number({ min: -2000, max: 2000, decimals: 2 }),
    ...measurement(C.ELECTRICAL_VEHICLE_BATTERY, BATTERY.BATTERY_POWER, U.KILOWATT, -2000, 2000),
  },
  auxiliary_voltage: {
    metric: 'v.b.12v.voltage',
    parse: number({ min: 0, max: 60, decimals: 2, positive: true }),
    ...measurement(C.ENERGY_SENSOR, T.ENERGY_SENSOR.VOLTAGE, U.VOLT, 0, 60),
  },
  charging_state: {
    metric: 'v.c.state',
    parse: charging,
    category: C.CHARGING_STATION,
    type: T.CHARGING_STATION.CHARGING_STATE,
    min: 0,
    max: 5,
    kind: 'enum',
  },
  charging: {
    metric: 'v.c.charging',
    parse: boolean,
    ...binary(C.ELECTRICAL_VEHICLE_CHARGE, CHARGE.CHARGE_ON),
  },
  plugged_in: {
    metric: 'v.c.pilot',
    parse: boolean,
    ...binary(C.ELECTRICAL_VEHICLE_CHARGE, CHARGE.PLUGGED),
  },
  charge_power: {
    metric: 'v.c.power',
    parse: number({ min: 0, max: 2000, decimals: 2 }),
    ...measurement(C.ELECTRICAL_VEHICLE_CHARGE, CHARGE.CHARGE_POWER, U.KILOWATT, 0, 2000),
  },
  charge_current: {
    metric: 'v.c.current',
    parse: number({ min: 0, max: 2000, decimals: 1 }),
    ...measurement(C.ELECTRICAL_VEHICLE_CHARGE, CHARGE.CHARGE_CURRENT, U.AMPERE, 0, 2000),
  },
  charge_voltage: {
    metric: 'v.c.voltage',
    parse: number({ min: 0, max: 1500, decimals: 1 }),
    ...measurement(C.ELECTRICAL_VEHICLE_CHARGE, CHARGE.CHARGE_VOLTAGE, U.VOLT, 0, 1500),
  },
  charge_energy: {
    metric: 'v.c.kwh',
    parse: number({ min: 0, max: 2000, decimals: 2 }),
    ...measurement(
      C.ELECTRICAL_VEHICLE_CHARGE,
      CHARGE.LAST_CHARGE_ENERGY_ADDED,
      U.KILOWATT_HOUR,
      0,
      2000,
    ),
  },
  grid_energy_total: {
    metric: 'v.c.kwh.grid.total',
    parse: number({ min: 0, max: 5_000_000, decimals: 2 }),
    ...counter(
      C.ELECTRICAL_VEHICLE_CHARGE,
      CHARGE.CHARGE_ENERGY_CONSUMPTION_TOTAL,
      U.KILOWATT_HOUR,
      5_000_000,
    ),
  },
  charge_limit: {
    metric: 'v.c.limit.soc',
    parse: number({ min: 0, max: 100, decimals: 1, positive: true }),
    ...measurement(C.ELECTRICAL_VEHICLE_CHARGE, CHARGE.TARGET_CHARGE_LIMIT, U.PERCENT, 0, 100),
  },
  charge_time_remaining: {
    // -1: not known by the module.
    metric: 'v.c.duration.full',
    parse: (text) =>
      /^\d{1,5}$/.test(text) && Number(text) <= 20_000 ? { state: Number(text) } : undefined,
    ...measurement(C.DURATION, T.DURATION.INTEGER, U.MINUTES, 0, 20_000),
  },
  cabin_temperature: {
    metric: 'v.e.cabintemp',
    parse: number({ min: -60, max: 100, decimals: 1 }),
    ...measurement(C.ELECTRICAL_VEHICLE_CLIMATE, CLIMATE.INDOOR_TEMPERATURE, U.CELSIUS, -60, 100),
  },
  outside_temperature: {
    metric: 'v.e.temp',
    parse: number({ min: -60, max: 100, decimals: 1 }),
    ...measurement(C.TEMPERATURE_SENSOR, T.SENSOR.DECIMAL, U.CELSIUS, -60, 100),
  },
  climate_on: {
    metric: 'v.e.hvac',
    parse: boolean,
    ...binary(C.ELECTRICAL_VEHICLE_CLIMATE, CLIMATE.CLIMATE_ON),
  },
  odometer: {
    metric: 'v.p.odometer',
    parse: number({ min: 0, max: 5_000_000, decimals: 1 }),
    ...counter(C.ELECTRICAL_VEHICLE_STATE, STATE.ODOMETER, U.KM, 5_000_000),
  },
  locked: {
    metric: 'v.e.locked',
    parse: boolean,
    ...binary(C.ELECTRICAL_VEHICLE_COMMAND, T.ELECTRICAL_VEHICLE_COMMAND.LOCK),
  },
  door_front_left: door('v.d.fl'),
  door_front_right: door('v.d.fr'),
  door_rear_left: door('v.d.rl'),
  door_rear_right: door('v.d.rr'),
  hood: door('v.d.hood'),
  trunk: door('v.d.trunk'),
  charge_port: door('v.d.cp'),
  tyre_front_left: tyre(0),
  tyre_front_right: tyre(1),
  tyre_rear_left: tyre(2),
  tyre_rear_right: tyre(3),
  position: {
    // Built by src/app.js from LATITUDE and LONGITUDE, when the option is on.
    category: C.TEXT,
    type: T.TEXT.TEXT,
    min: 0,
    max: 1,
    kind: 'text',
  },
};

/** The order of the features in a device (the one of FEATURES). */
export const FEATURE_KEYS = Object.keys(FEATURES);

/** The Last Will of the module: "yes" when it connects, "no" when it is gone. */
export const CONNECTED = 's.v3.connected';
/** The type of vehicle set in the module ("NL", "RT", "DEMO"...). */
export const VEHICLE_TYPE = 'v.type';
export const LATITUDE = 'v.p.latitude';
export const LONGITUDE = 'v.p.longitude';

/** Metric -> the keys of the features it feeds (four for the tyres). */
export const BY_METRIC = new Map();
for (const [key, { metric }] of Object.entries(FEATURES)) {
  if (metric) {
    BY_METRIC.set(metric, [...(BY_METRIC.get(metric) ?? []), key]);
  }
}

export const POSITION_METRICS = [LATITUDE, LONGITUDE];

/** The metrics asked of the broker, one by one: nothing else ever reaches the integration. */
export const metricsFor = (config) => [
  CONNECTED,
  VEHICLE_TYPE,
  ...BY_METRIC.keys(),
  ...(config.publishPosition ? POSITION_METRICS : []),
];

/**
 * The topic filter of a metric: under the prefix typed, else of every
 * `ovms/<user>/<vehicle id>/`. A module without a user publishes on
 * `ovms//<vehicle id>/`: `+` matches that empty level too.
 */
export const topicOf = (config, metric) =>
  `${config.prefix ?? 'ovms/+/+/'}metric/${metric.replaceAll('.', '/')}`;

/**
 * A topic -> { base, metric }: `base` is what comes before "metric/" (the
 * same text for one module, whether its prefix was typed or not).
 */
export function parseTopic(topic, config) {
  if (typeof topic !== 'string') {
    return undefined;
  }
  let base;
  if (config.prefix !== undefined) {
    base = config.prefix;
  } else {
    base = /^ovms\/[^/]*\/[^/]+\//.exec(topic)?.[0];
  }
  if (base === undefined || !topic.startsWith(`${base}metric/`)) {
    return undefined;
  }
  return { base, metric: topic.slice(base.length + 'metric/'.length).replaceAll('/', '.') };
}

/** `v.type`: a short code, or undefined. */
export const parseType = (text) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/.test(text) ? text : undefined;

/**
 * The Gladys device of a vehicle: the features of the metrics seen (in the
 * FEATURES order), names in the configured language. Its name never holds the
 * user name nor the vehicle id of the module (often a number plate).
 */
export function buildDevice(gladys, { id, type, features }, language) {
  const ids = gladys.externalIds(DEVICE_TYPE, id);
  const lang = language === 'en' ? 'en' : 'fr';
  return {
    name: `${DEVICE_NAME[lang]} ${id.slice(0, 4)}`,
    external_id: ids.device,
    model: type ? `OVMS ${type}` : 'OVMS',
    should_poll: false,
    params: [],
    features: FEATURE_KEYS.filter((key) => features.has(key)).map((key) => {
      const f = FEATURES[key];
      return {
        name: FEATURE_NAMES[lang][key],
        external_id: ids.feature(key),
        category: f.category,
        type: f.type,
        ...(f.unit ? { unit: f.unit } : {}),
        min: f.min,
        max: f.max,
        read_only: true,
        has_feedback: false,
        keep_history: f.kind !== 'text',
      };
    }),
  };
}
