// The app against the SDK's fake Gladys, a fake broker and a virtual clock.

import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { OvmsApp } from '../../src/app.js';
import { buildDevice } from '../../src/car.js';
import { registerHandlers } from '../../src/handlers.js';
import { vehicleId } from '../../src/identity.js';
import { memoryStore } from '../../src/store.js';
import { testClock, settle } from './clock.js';
import { fakeConnector } from './fakeMqtt.js';

export { settle };

export const SELECTOR = 'test-integration';
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const PASSWORD = 'S3cr3t-Pa55word!';
export const VIN = '5YJ3E7EB0KF123456';
export const CONFIG = { broker_url: '192.168.1.20', username: 'gladys', password: PASSWORD };
export const SALT = '00112233445566778899aabbccddeeff';
/** The user name and the vehicle id (a number plate) of the module: never shown. */
export const USER = 'jane-ovms';
export const PLATE = 'AB-123-CD';
export const BASE = `ovms/${USER}/${PLATE}/`;
export const DEVICE = (base = BASE) => `ext:${SELECTOR}:vehicle:${vehicleId(SALT, base)}`;
export const F = (key, base = BASE) => `${DEVICE(base)}:${key}`;
/** A store that already has the salt of the tests (and `more`). */
export const saltedStore = (more = {}, options) => memoryStore({ salt: SALT, ...more }, options);

/** What a module publishes: metric -> payload, as in its docs. */
export function metrics(over = {}) {
  return {
    's.v3.connected': 'yes',
    'v.type': 'NL',
    'v.vin': VIN,
    'v.b.soc': '88.5',
    'v.b.soh': '96',
    'v.b.range.est': '231',
    'v.b.range.ideal': '270',
    'v.b.temp': '18',
    'v.b.voltage': '385.5',
    'v.b.power': '-6.6',
    'v.b.12v.voltage': '13.1',
    'v.c.state': 'charging',
    'v.c.charging': 'yes',
    'v.c.pilot': 'yes',
    'v.c.power': '6.6',
    'v.c.current': '28.7',
    'v.c.voltage': '230',
    'v.c.kwh': '5.06',
    'v.c.kwh.grid.total': '1234.5',
    'v.c.limit.soc': '90',
    'v.c.duration.full': '95',
    'v.e.cabintemp': '20.8',
    'v.e.temp': '-2.5',
    'v.e.hvac': 'no',
    'v.p.odometer': '16530',
    'v.e.locked': 'yes',
    'v.d.fl': 'no',
    'v.d.fr': 'no',
    'v.d.rl': 'no',
    'v.d.rr': 'no',
    'v.d.hood': 'no',
    'v.d.trunk': 'yes',
    'v.d.cp': 'yes',
    'v.t.pressure': '250,251.5,240,241',
    'v.p.latitude': '48.858372',
    'v.p.longitude': '2.294481',
    'v.p.location': 'Home sweet home',
    'v.p.speed': '12',
    ...over,
  };
}

/** Does an MQTT topic match a filter with `+` levels? */
export const matches = (filter, topic) => {
  const f = filter.split('/');
  const t = topic.split('/');
  return f.length === t.length && f.every((level, i) => level === '+' || level === t[i]);
};

export const topic = (metric, base = BASE) => `${base}metric/${metric.replaceAll('.', '/')}`;

/** Delivers metrics as a broker would: only what the client subscribed to. */
export function deliver(client, values = metrics(), { base = BASE, retain = false } = {}) {
  for (const [metric, payload] of Object.entries(values)) {
    const name = topic(metric, base);
    if (client.subscriptions.some((filter) => matches(filter, name))) {
      client.deliver(name, payload, { retain });
    }
  }
}

export function memoryLogger() {
  const lines = [];
  const log =
    (level) =>
    (...args) =>
      lines.push(
        `${level} ${args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')}`,
      );
  return {
    lines,
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    child() {
      return this;
    },
  };
}

/**
 * A created device, as Gladys keeps it: `values` gives last_value /
 * last_value_string and last_value_changed per feature key.
 */
export function createdDevice({ base = BASE, features, values = {}, language = 'fr' } = {}) {
  const gladys = createFakeGladys({ selector: SELECTOR });
  const keys = new Set(features ?? Object.keys(values));
  const device = buildDevice(gladys, { id: vehicleId(SALT, base), features: keys }, language);
  for (const feature of device.features) {
    const key = feature.external_id.split(':').at(-1);
    const entry = values[key];
    if (entry) {
      if (typeof entry.value === 'string') {
        feature.last_value_string = entry.value;
      } else {
        feature.last_value = entry.value;
      }
      feature.last_value_changed = entry.at;
    }
  }
  return device;
}

export async function setup({
  config = CONFIG,
  devices = [],
  store = saltedStore(),
  clock = testClock({ start: Date.parse('2026-03-01T12:00:00Z') }),
  open = true,
  getConfig,
  wait = true,
} = {}) {
  const logger = memoryLogger();
  const gladys = createFakeGladys({ selector: SELECTOR, config, devices, logger });
  if (getConfig) {
    const original = gladys.getConfig.bind(gladys);
    gladys.getConfig = () => getConfig(original);
  }
  const mqtt = fakeConnector();
  const app = new OvmsApp({
    gladys,
    logger,
    connect: mqtt.connect,
    now: clock.now,
    monotonic: clock.monotonic,
    timers: clock.timers,
    store,
  });
  registerHandlers(gladys, app, logger);
  // `wait: false`: /data does not answer, only the virtual clock frees the start.
  const connected = gladys.connect();
  if (wait) {
    await connected;
  }
  await settle();
  if (open && mqtt.last) {
    mqtt.last.open();
    await settle();
  }
  return { gladys, app, mqtt, clock, store, logger };
}

/** Lets the event loop turn until `condition()` holds (bounded: throws after 200 turns). */
export async function until(condition, what = 'condition') {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) {
      return;
    }
    await settle(1);
  }
  throw new Error(`never: ${what}`);
}

/** A promise bounded in real time: a test fails, it never hangs. */
export function within(promise, ms = 5000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The states Gladys received for a feature. */
export const statesOf = (gladys, id) =>
  gladys.fake.states.filter((s) => s.device_feature_external_id === id);

/** The last status message (English). */
export const statusText = (gladys) => gladys.fake.connectionStatus?.message?.en ?? '';
