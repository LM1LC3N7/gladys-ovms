// -----------------------------------------------------------------------------
// The whole app: SDK fake Gladys, fake broker, virtual clock, and the wiring
// of index.js (src/handlers.js).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FEATURE_KEYS } from '../src/car.js';
import { ACTIONS, LIMITS, TIMINGS } from '../src/constants.js';
import { credentialsKey, normalizeConfig } from '../src/config.js';
import { refusedMark } from '../src/identity.js';
import { memoryStore } from '../src/store.js';
import {
  BASE,
  CONFIG,
  DEVICE,
  F,
  MINUTE,
  PASSWORD,
  PLATE,
  SALT,
  SECOND,
  USER,
  VIN,
  createdDevice,
  deliver,
  metrics,
  saltedStore,
  settle,
  setup,
  statesOf,
  statusText,
  topic,
  until,
  within,
} from './helpers/app.js';

const HOUR = 60 * MINUTE;
const POSITION_ON = { ...CONFIG, publish_position: true };
const discovered = (gladys) => gladys.fake.discoveredDevices ?? [];
const badge = (gladys, id = DEVICE()) =>
  gladys.fake.transports.findLast((t) => t.device_external_id === id)?.transport;
const mark = (config) => refusedMark(SALT, credentialsKey(normalizeConfig(config)));

test('discovery: one device per module, nothing personal in it', async () => {
  const { gladys, mqtt, clock } = await setup();
  deliver(mqtt.last);
  await clock.advance(3 * SECOND);
  const [device, ...others] = discovered(gladys);
  assert.equal(others.length, 0);
  assert.equal(device.external_id, DEVICE());
  assert.match(device.name, /^Véhicule OVMS [0-9a-f]{4}$/);
  assert.equal(device.model, 'OVMS NL');
  assert.deepEqual(
    device.features.map((f) => f.external_id),
    FEATURE_KEYS.filter((k) => k !== 'position').map((k) => F(k)),
  );
  assert.doesNotMatch(JSON.stringify(device), new RegExp(`${USER}|${PLATE}|${VIN}|Home|48\\.8`));
});

test('subscriptions: metric by metric, never a "#", nor the VIN, nor the position when off', async () => {
  const { mqtt } = await setup();
  const topics = mqtt.last.subscriptions;
  assert.ok(topics.includes('ovms/+/+/metric/v/b/soc'));
  assert.ok(topics.every((t) => t.startsWith('ovms/+/+/metric/') && !t.includes('#')));
  assert.ok(!topics.some((t) => /vin|latitude|longitude|location|speed/.test(t)));
});

test('nothing is ever published on the broker, whatever happens', async () => {
  const device = createdDevice({ features: FEATURE_KEYS });
  const { gladys, mqtt, clock, app } = await setup({ devices: [device], config: POSITION_ON });
  deliver(mqtt.last);
  await clock.advance(30 * MINUTE);
  await gladys.fake.scanRequest();
  const test = gladys.fake.action(ACTIONS.TEST);
  await settle();
  mqtt.last.open();
  await clock.advance(11 * SECOND);
  await within(test);
  mqtt.clients[0].close();
  await clock.advance(MINUTE);
  app.stop();
  assert.equal(mqtt.clients.length, 2);
  for (const client of mqtt.clients) {
    assert.deepEqual(client.published, []);
  }
});

test('live values are sent at once; retained ones never are', async () => {
  const device = createdDevice({ features: ['battery_level', 'locked', 'tyre_rear_right'] });
  const { gladys, mqtt, clock } = await setup({ devices: [device] });
  deliver(mqtt.last, metrics(), { retain: true });
  await clock.advance(MINUTE);
  assert.equal(gladys.fake.states.length, 0, 'an age nobody knows');
  assert.equal(discovered(gladys).length, 1, 'but the vehicle is in Discovery');
  assert.equal(gladys.fake.connectionStatus.connected, false);
  assert.match(statusText(gladys), /1 vehicle\(s\) known, none sending now/);
  assert.equal(badge(gladys), 'unreachable');
  deliver(mqtt.last, { 'v.b.soc': '61', 'v.e.locked': 'no', 'v.t.pressure': '1,2,3,241' });
  await clock.advance(2 * SECOND);
  assert.equal(gladys.fake.lastState(F('battery_level')), 61);
  assert.equal(gladys.fake.lastState(F('locked')), 0);
  assert.equal(gladys.fake.lastState(F('tyre_rear_right')), 2.41);
  assert.ok(gladys.fake.states.every((s) => s.created_at === undefined));
  assert.equal(gladys.fake.connectionStatus.connected, true);
  assert.match(statusText(gladys), /1 vehicle\(s\) online out of 1/);
  assert.equal(badge(gladys), 'local');
});

test('"yes" retained proves nothing; "no" takes the vehicle offline', async () => {
  const device = createdDevice({ features: ['battery_level'] });
  const { gladys, mqtt, clock } = await setup({ devices: [device] });
  deliver(mqtt.last, { 's.v3.connected': 'yes' }, { retain: true });
  await clock.advance(3 * SECOND);
  assert.equal(gladys.fake.connectionStatus.connected, false);
  deliver(mqtt.last, { 's.v3.connected': 'yes' });
  await clock.advance(SECOND);
  assert.equal(gladys.fake.connectionStatus.connected, false, 'its metrics count, not its word');
  deliver(mqtt.last, { 'v.b.soc': '50' });
  await clock.advance(SECOND);
  assert.equal(badge(gladys), 'local');
  deliver(mqtt.last, { 's.v3.connected': 'no' });
  await clock.advance(SECOND);
  assert.equal(badge(gladys), 'unreachable');
  assert.equal(gladys.fake.connectionStatus.connected, false);
});

test('an hour of silence: offline; a sending every 20 min keeps it online', async () => {
  const device = createdDevice({ features: ['battery_level'] });
  const { gladys, mqtt, clock } = await setup({ devices: [device] });
  for (let i = 0; i < 4; i += 1) {
    deliver(mqtt.last, { 'v.b.soc': '50' });
    await clock.advance(20 * MINUTE);
    assert.equal(badge(gladys), 'local');
  }
  await clock.advance(38 * MINUTE);
  assert.equal(badge(gladys), 'local', '58 min');
  await clock.advance(4 * MINUTE);
  assert.equal(badge(gladys), 'unreachable', '62 min');
  assert.match(statusText(gladys), /none sending now/);
});

test('an emptied or unreadable topic is unknown: nothing sent, no vehicle made', async () => {
  const device = createdDevice({ features: ['battery_level'] });
  const { gladys, mqtt, clock, app } = await setup({ devices: [device] });
  deliver(mqtt.last, { 'v.b.soc': '' });
  assert.equal(app.vehicles.size, 0);
  for (const bad of ['nan', '-5', '1000', '12 %', Buffer.from([0xff, 0xfe]), 'x'.repeat(2000)]) {
    mqtt.last.deliver(topic('v.b.soc'), bad);
  }
  await clock.advance(5 * SECOND);
  assert.equal(statesOf(gladys, F('battery_level')).length, 0);
});

test('a device created later gets the live values, dated; retained ones no', async () => {
  const { gladys, mqtt, clock } = await setup();
  deliver(mqtt.last, { 'v.b.soc': '10', 'v.e.locked': 'no' }, { retain: true });
  const at = new Date(clock.now()).toISOString().slice(0, 16);
  deliver(mqtt.last, { 'v.b.soc': '62' });
  await clock.advance(5 * MINUTE);
  const [device] = discovered(gladys);
  await gladys.fake.deviceCreated(device);
  await clock.advance(2 * SECOND);
  const [state, ...more] = gladys.fake.states;
  assert.equal(more.length, 0);
  assert.equal(state.state, 62);
  assert.equal(state.created_at.slice(0, 16), at);
});

test('counters never go down; deleting the device is the way out', async () => {
  const device = createdDevice({
    values: { odometer: { value: 16530, at: '2026-02-01T00:00:00Z' } },
  });
  const { gladys, mqtt, clock } = await setup({ devices: [device] });
  deliver(mqtt.last, { 'v.p.odometer': '100' });
  await clock.advance(2 * SECOND);
  assert.equal(statesOf(gladys, F('odometer')).length, 0);
  deliver(mqtt.last, { 'v.p.odometer': '16531' });
  await clock.advance(2 * SECOND);
  assert.equal(gladys.fake.lastState(F('odometer')), 16531);
  await gladys.fake.deviceDeleted(device);
  await settle();
  deliver(mqtt.last, { 'v.p.odometer': '100' });
  await gladys.fake.deviceCreated(createdDevice({ features: ['odometer'] }));
  await clock.advance(12 * SECOND);
  assert.equal(gladys.fake.lastState(F('odometer')), 100);
});

// --- Position ----------------------------------------------------------------------

test('position off: not asked for, and a stray message is dropped', async () => {
  const device = createdDevice({ features: ['position'] });
  const { gladys, mqtt, clock, app } = await setup({ devices: [device] });
  mqtt.last.deliver(topic('v.p.latitude'), '48.858372');
  mqtt.last.deliver(topic('v.p.longitude'), '2.294481');
  await clock.advance(5 * SECOND);
  assert.equal(app.vehicles.size, 0);
  assert.equal(statesOf(gladys, F('position')).length, 0);
});

test('position on: rounded, paired, sent while moving without a pause, never logged', async () => {
  const device = createdDevice({ features: ['position'] });
  const { gladys, mqtt, clock, logger } = await setup({
    devices: [device],
    config: POSITION_ON,
  });
  assert.ok(mqtt.last.subscriptions.includes('ovms/+/+/metric/v/p/latitude'));
  deliver(mqtt.last, { 'v.p.latitude': '48.858372' });
  await clock.advance(3 * SECOND);
  assert.equal(statesOf(gladys, F('position')).length, 0, 'half a position');
  for (let i = 0; i < 30; i += 1) {
    deliver(mqtt.last, { 'v.p.latitude': `48.85${i % 7}372`, 'v.p.longitude': '2.294481' });
    await clock.advance(SECOND);
  }
  const sent = statesOf(gladys, F('position'));
  assert.ok(sent.length >= 2 && sent.length <= 4, `${sent.length} positions in 30 s`);
  assert.ok(sent.every((s) => /^48\.85\d, 2\.294$/.test(s.text)));
  assert.doesNotMatch(logger.lines.join('\n') + statusText(gladys), /48\.8|2\.29/);
});

test('position: never two halves of different moments (offline in between)', async () => {
  const device = createdDevice({ features: ['position'] });
  const { gladys, mqtt, clock } = await setup({ devices: [device], config: POSITION_ON });
  deliver(mqtt.last, { 'v.p.latitude': '48.858372' });
  deliver(mqtt.last, { 's.v3.connected': 'no' });
  deliver(mqtt.last, { 'v.p.longitude': '9.1' });
  await clock.advance(5 * SECOND);
  assert.equal(statesOf(gladys, F('position')).length, 0);
  deliver(mqtt.last, { 'v.p.latitude': '50.1' }, { retain: true });
  await clock.advance(5 * SECOND);
  assert.equal(statesOf(gladys, F('position')).length, 0, 'a retained half proves nothing');
});

test('position turned off then on: erased and unsubscribed, then asked again, no reconnection', async () => {
  const device = createdDevice({
    values: { position: { value: '48.858, 2.294', at: '2026-02-01T00:00:00Z' } },
  });
  const { gladys, mqtt, clock } = await setup({ devices: [device], config: POSITION_ON });
  await gladys.fake.configUpdated(CONFIG);
  await clock.advance(2 * SECOND);
  assert.equal(statesOf(gladys, F('position')).at(-1).text, '');
  assert.ok(!mqtt.last.subscriptions.some((t) => /latitude|longitude/.test(t)));
  await gladys.fake.configUpdated(POSITION_ON);
  await clock.advance(SECOND);
  assert.ok(mqtt.last.subscriptions.some((t) => /latitude/.test(t)));
  assert.equal(mqtt.clients.length, 1);
});

test('position turned off while the integration was stopped: erased at the start', async () => {
  const device = createdDevice({
    values: { position: { value: '48.858, 2.294', at: '2026-02-01T00:00:00Z' } },
  });
  const { gladys, clock } = await setup({ devices: [device], open: false });
  await clock.advance(2 * SECOND);
  assert.equal(statesOf(gladys, F('position')).at(-1).text, '');
});

// --- Prefix, several vehicles --------------------------------------------------------

test('a typed prefix: its topics only, the same device as without it', async () => {
  const { gladys, mqtt, clock } = await setup({ config: { ...CONFIG, topic_prefix: BASE } });
  assert.ok(mqtt.last.subscriptions.includes(`${BASE}metric/v/b/soc`));
  assert.ok(mqtt.last.subscriptions.every((t) => t.startsWith(BASE)));
  deliver(mqtt.last);
  await clock.advance(3 * SECOND);
  assert.equal(discovered(gladys)[0].external_id, DEVICE());
  assert.doesNotMatch(statusText(gladys), new RegExp(`${USER}|${PLATE}`));
});

test(`at most ${LIMITS.vehicles} vehicles, the others said`, async () => {
  const { gladys, mqtt, clock } = await setup();
  for (let i = 0; i < LIMITS.vehicles + 3; i += 1) {
    deliver(mqtt.last, { 'v.b.soc': '50' }, { base: `ovms/u/v${i}/` });
  }
  await clock.advance(3 * SECOND);
  assert.equal(discovered(gladys).length, LIMITS.vehicles);
  assert.match(statusText(gladys), /3 other vehicle\(s\) ignored/);
});

test('nothing on the broker: said after 30 s, with what to check', async () => {
  const { gladys, clock } = await setup();
  assert.match(statusText(gladys), /waiting for OVMS/);
  await clock.advance(31 * SECOND);
  assert.match(statusText(gladys), /nothing from OVMS.*server V3/);
  assert.equal(gladys.fake.connectionStatus.connected, false);
});

// --- Refusals, pauses -----------------------------------------------------------------

test('refused credentials: stopped for good, marked in /data, never sent again', async () => {
  const { gladys, mqtt, clock, store } = await setup({ open: false });
  mqtt.last.refuse(5);
  await settle();
  assert.match(statusText(gladys), /refused the connection \(not authorized\): stopped/);
  assert.ok(mqtt.last.ended);
  assert.deepEqual(store.data.refused, mark(CONFIG));
  await clock.advance(72 * HOUR);
  assert.equal(mqtt.clients.length, 1);
  // Saved again unchanged, and a restart of the container: still stopped.
  await gladys.fake.configUpdated(CONFIG);
  const again = await setup({ open: false, store });
  await again.clock.advance(HOUR);
  assert.equal(mqtt.clients.length + again.mqtt.clients.length, 1);
  assert.match(statusText(again.gladys), /^Stopped/);
});

test('new credentials are always tried, even with the mark of the refused ones', async () => {
  const other = { ...CONFIG, password: 'another' };
  const store = saltedStore({ refused: mark(CONFIG) });
  const { gladys, mqtt, app } = await setup({ open: false, store });
  assert.equal(mqtt.clients.length, 0);
  // The same two bytes for the new ones (a collision): compared exactly in memory.
  app.memory.refused = mark(other);
  await gladys.fake.configUpdated(other);
  await until(() => mqtt.clients.length === 1, 'the new credentials tried');
  mqtt.last.open();
  await settle();
  assert.equal(store.data.refused, null, 'erased as soon as credentials are accepted');
});

test('a restart with other credentials than the refused ones connects', async () => {
  const store = saltedStore({ refused: mark({ ...CONFIG, password: 'old' }) });
  const { mqtt } = await setup({ store });
  assert.equal(mqtt.clients.length, 1);
  assert.equal(store.data.refused, null);
});

test('closed without an answer twice: spaced tries, kept across a restart', async () => {
  const { gladys, mqtt, clock, store } = await setup({ open: false });
  const drop = () => {
    mqtt.last.options.onAttempt();
    mqtt.last.options.onOpen();
    mqtt.last.close();
  };
  drop();
  await settle();
  assert.match(statusText(gladys), /unreachable/);
  drop();
  await settle();
  assert.match(statusText(gladys), /closed the connection twice.*15 min/);
  assert.equal(store.data.refused, null, 'not a refusal');
  await clock.advance(14 * MINUTE);
  assert.equal(mqtt.clients.length, 1);
  const again = await setup({ open: false, store, clock });
  assert.equal(again.mqtt.clients.length, 0, 'the pause outlives the container');
  await clock.advance(2 * MINUTE);
  assert.equal(mqtt.clients.length, 2);
  drop();
  drop();
  await settle();
  assert.match(statusText(gladys), /1 h/, 'the second wait');
  await clock.advance(61 * MINUTE);
  mqtt.last.open();
  await settle();
  assert.deepEqual(store.data.pause, { failures: 0, until: 0 });
});

test('unreachable broker: the client keeps trying, slower after three failures', async () => {
  const { gladys, mqtt } = await setup({ open: false });
  const client = mqtt.last;
  client.options.reconnectPeriod = TIMINGS.reconnectPeriod;
  for (let i = 0; i < 3; i += 1) {
    client.emit('error', Object.assign(new Error('x'), { code: 'ECONNREFUSED' }));
    client.close();
  }
  assert.equal(client.options.reconnectPeriod, TIMINGS.reconnectSlow);
  assert.match(statusText(gladys), /unreachable \(ECONNREFUSED\)/);
  client.open();
  assert.equal(client.options.reconnectPeriod, TIMINGS.reconnectPeriod);
  assert.equal(client.ended, false);
});

test('broker lost: every vehicle offline until it sends again', async () => {
  const device = createdDevice({ features: ['battery_level'] });
  const { gladys, mqtt, clock } = await setup({ devices: [device] });
  deliver(mqtt.last, { 'v.b.soc': '50' });
  await clock.advance(SECOND);
  mqtt.last.close();
  await settle();
  assert.equal(badge(gladys), 'unreachable');
  assert.match(statusText(gladys), /lost/);
  mqtt.last.open();
  deliver(mqtt.last, { 'v.b.soc': '50' }, { retain: true });
  await clock.advance(SECOND);
  assert.equal(badge(gladys), 'unreachable', 'retained again: no proof');
});

test('MQTT 5 not supported: 3.1.1, said in the status', async () => {
  const { gladys, mqtt, clock } = await setup({ open: false });
  mqtt.last.refuse(132);
  await settle();
  assert.equal(mqtt.last.options.protocolVersion, 4);
  mqtt.last.open();
  deliver(mqtt.last, { 'v.b.soc': '50' });
  await clock.advance(SECOND);
  assert.match(statusText(gladys), /MQTT 3\.1\.1/);
});

// --- /data ------------------------------------------------------------------------------

test('the salt is saved before any connection, once', async () => {
  const store = memoryStore();
  const { mqtt, app } = await setup({ store });
  assert.match(store.data.salt, /^[0-9a-f]{32}$/);
  assert.equal(app.memory.salt, store.data.salt);
  assert.equal(store.saves, 1);
  assert.equal(mqtt.clients.length, 1);
});

test('/data not writable: no connection, tried again every 10 s without end', async () => {
  const store = memoryStore(null, { failing: true });
  const { gladys, mqtt, clock } = await setup({ store });
  assert.match(statusText(gladys), /could not be read or saved/);
  await clock.advance(10 * MINUTE);
  assert.equal(mqtt.clients.length, 0);
  store.failing = false;
  await clock.advance(11 * SECOND);
  assert.equal(mqtt.clients.length, 1);
});

test('/data unreadable: never written over, then read when it answers', async () => {
  const store = saltedStore();
  const load = store.load;
  let reads = 0;
  store.load = async () => {
    reads += 1;
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  };
  const { mqtt, clock, app } = await setup({ store });
  await clock.advance(MINUTE);
  assert.ok(reads >= 5 && reads <= 8, `${reads} reads in a minute`);
  assert.equal(store.saves, 0);
  store.load = load;
  await clock.advance(11 * SECOND);
  assert.equal(mqtt.clients.length, 1);
  assert.equal(app.memory.salt, SALT);
});

test('/data slow: one read at a time, and stop() waits for nothing', async () => {
  const store = saltedStore();
  let reads = 0;
  let answer;
  store.load = () => {
    reads += 1;
    return new Promise((resolve) => {
      answer = resolve;
    });
  };
  const { gladys, mqtt, clock, app } = await setup({ store, wait: false });
  await clock.advance(2 * MINUTE);
  assert.equal(reads, 1);
  assert.match(statusText(gladys), /could not be read or saved/);
  answer({ salt: SALT });
  await clock.advance(11 * SECOND);
  assert.equal(mqtt.clients.length, 1);
  store.save = () => new Promise(() => {});
  mqtt.last.refuse(5);
  await settle();
  assert.equal(app.stop(), undefined);
  assert.equal(clock.pending, 1, 'only the bound of the running save');
  await clock.advance(6 * SECOND);
  assert.equal(clock.pending, 0);
});

test('a failed save is tried again every minute', async () => {
  const { mqtt, clock, store } = await setup({ open: false });
  store.failing = true;
  mqtt.last.refuse(5);
  await settle();
  assert.equal(store.data.refused, undefined);
  store.failing = false;
  await clock.advance(MINUTE + SECOND);
  assert.deepEqual(store.data.refused, mark(CONFIG));
});

// --- Gladys -------------------------------------------------------------------------------

test('getConfig failing on "connected": tried again until it answers', async () => {
  let fail = false;
  let calls = 0;
  // The first read is the SDK's own (it must succeed, else the SDK closes).
  const { gladys, mqtt, clock } = await setup({
    getConfig: (original) => {
      fail = calls === 0 ? false : fail;
      calls += 1;
      const answer = fail ? Promise.reject(new Error('503')) : original();
      fail = calls === 1 ? true : fail;
      return answer;
    },
  });
  assert.match(statusText(gladys), /could not be read from Gladys/);
  await clock.advance(10 * MINUTE);
  assert.equal(mqtt.clients.length, 0);
  fail = false;
  await clock.advance(5 * MINUTE + SECOND);
  assert.equal(mqtt.clients.length, 1);
});

test('a reconnection to Gladys: the same client, everything said again, no old value', async () => {
  const device = createdDevice({ features: ['battery_level'] });
  const { gladys, mqtt, clock, app } = await setup({ devices: [device] });
  deliver(mqtt.last, { 'v.b.soc': '50' });
  await clock.advance(3 * SECOND);
  const states = gladys.fake.states.length;
  let badges = 0;
  const original = gladys.publishTransports.bind(gladys);
  gladys.publishTransports = (entries) => {
    badges += 1;
    return original(entries);
  };
  await app.gladysConnected();
  await clock.advance(3 * SECOND);
  assert.equal(mqtt.clients.length, 1);
  assert.equal(badges, 1);
  assert.equal(gladys.fake.states.length, states);
});

test('a created feature is never lost when its metric is not seen', async () => {
  const device = createdDevice({ features: ['battery_level', 'climate_on'] });
  const { gladys, mqtt, clock } = await setup({ devices: [device] });
  deliver(mqtt.last, { 'v.b.soc': '50' });
  await clock.advance(3 * SECOND);
  assert.deepEqual(
    discovered(gladys)[0].features.map((f) => f.external_id),
    [F('battery_level'), F('climate_on')],
  );
});

test('the language: English names, changed without a reconnection', async () => {
  const { gladys, mqtt, clock } = await setup();
  deliver(mqtt.last, { 'v.b.soc': '50' });
  await clock.advance(3 * SECOND);
  await gladys.fake.configUpdated({ ...CONFIG, language: 'en' });
  await clock.advance(SECOND);
  assert.match(discovered(gladys)[0].name, /^OVMS vehicle /);
  assert.equal(mqtt.clients.length, 1);
});

// --- The button ----------------------------------------------------------------------------

const press = (gladys) => gladys.fake.action(ACTIONS.TEST);
const answerOf = (result) => result?.message?.en ?? result?.en ?? JSON.stringify(result);

test('button: how many vehicles and connected modules, never which', async () => {
  const { gladys, mqtt, clock } = await setup();
  const result = press(gladys);
  await settle();
  const probe = mqtt.last;
  probe.open();
  assert.deepEqual(probe.subscriptions, [
    'ovms/+/+/metric/s/v3/connected',
    'ovms/+/+/metric/v/b/soc',
  ]);
  deliver(probe, metrics(), { retain: true });
  deliver(probe, { 'v.b.soc': '5' }, { base: 'ovms/u/other/', retain: true });
  await clock.advance(11 * SECOND);
  const text = answerOf(await within(result));
  assert.match(text, /2 OVMS vehicle\(s\) found, 1 with its module/);
  assert.doesNotMatch(text, new RegExp(`${USER}|${PLATE}`));
  assert.ok(probe.ended);
});

test('modules without a user (ovms//<vehicle id>/): one device each, counted by the button', async () => {
  const bases = ['ovms//CAR1/', 'ovms//CAR2/', 'ovms/u/CAR1/'];
  const { gladys, mqtt, clock } = await setup();
  bases.forEach((base, i) => deliver(mqtt.last, { 'v.b.soc': String(10 + i) }, { base }));
  await clock.advance(3 * SECOND);
  assert.deepEqual(
    discovered(gladys)
      .map((d) => d.external_id)
      .sort(),
    bases.map((base) => DEVICE(base)).sort(),
  );
  const result = press(gladys);
  await settle();
  mqtt.last.open();
  for (const base of bases) deliver(mqtt.last, { 'v.b.soc': '5' }, { base, retain: true });
  await clock.advance(11 * SECOND);
  assert.match(answerOf(await within(result)), /3 OVMS vehicle\(s\) found/);
});

test('button: a connection closed without a word is answered at once, sent once', async () => {
  const { gladys, mqtt } = await setup();
  const result = press(gladys);
  await settle();
  mqtt.last.close();
  assert.match(answerOf(await within(result)), /closed the connection/);
  assert.ok(mqtt.last.ended);
  assert.match(answerOf(await within(press(gladys))), /Wait a few seconds/);
  assert.equal(mqtt.clients.length, 2);
});

test('button: after a refusal, a success lifts the stop; another refusal keeps it', async () => {
  const { gladys, mqtt, clock, store } = await setup({ open: false });
  mqtt.last.refuse(135);
  await settle();
  let result = press(gladys);
  await settle();
  mqtt.last.refuse(135);
  assert.match(answerOf(await within(result)), /refused the connection: not authorized/);
  assert.ok(store.data.refused);
  await clock.advance(11 * SECOND);
  result = press(gladys);
  await settle();
  mqtt.last.open();
  await clock.advance(11 * SECOND);
  await within(result);
  assert.equal(store.data.refused, null);
  assert.equal(mqtt.clients.length, 4, 'main, two tests, then main again');
});

test('button: a clear refusal ends the pause: the main connection does not send them again', async () => {
  const until15 = Date.parse('2026-03-01T12:10:00Z');
  const store = saltedStore({ pause: { failures: 1, until: until15 } });
  const { gladys, mqtt, clock } = await setup({ store, open: false });
  assert.equal(mqtt.clients.length, 0);
  const result = press(gladys);
  await settle();
  mqtt.last.refuse(5);
  await within(result);
  await clock.advance(HOUR);
  assert.equal(mqtt.clients.length, 1);
  assert.match(statusText(gladys), /stopped/);
});

test('button: a refusal never stops a client that is connected', async () => {
  const { gladys, mqtt, store } = await setup();
  const [main] = mqtt.clients;
  const result = press(gladys);
  await settle();
  mqtt.last.refuse(5);
  assert.match(answerOf(await within(result)), /refused the connection/);
  assert.equal(main.ended, false);
  assert.equal(store.data.refused, undefined);
});

test('button: other credentials refused do not stop the ones in use', async () => {
  let other = false;
  const { gladys, mqtt, store } = await setup({
    open: false,
    getConfig: async (original) => ({
      ...(await original()),
      ...(other ? { password: 'another-one' } : {}),
    }),
  });
  const [main] = mqtt.clients;
  other = true;
  const result = press(gladys);
  await settle();
  mqtt.last.refuse(5);
  await within(result);
  assert.equal(main.ended, false);
  assert.equal(store.data.refused, undefined);
});

// --- Guards ----------------------------------------------------------------------------------

test('new credentials end the pause of the unanswered ones', async () => {
  const until15 = Date.parse('2026-03-01T12:10:00Z');
  const store = saltedStore({ pause: { failures: 1, until: until15 } });
  const { gladys, mqtt } = await setup({ store, open: false });
  assert.equal(mqtt.clients.length, 0);
  await gladys.fake.configUpdated({ ...CONFIG, password: 'another-one' });
  await settle();
  assert.equal(mqtt.clients.length, 1);
  assert.deepEqual(store.data.pause, { failures: 0, until: 0 });
});

test('a payload over the limit is not read: not even a vehicle', async () => {
  const { app, mqtt } = await setup();
  deliver(mqtt.last, { 'v.b.soc': '1'.repeat(LIMITS.payloadBytes + 1) });
  assert.equal(app.vehicles.size, 0);
});

test('an erased position is erased once, not at every connection to Gladys', async () => {
  const device = createdDevice({
    values: { position: { value: '', at: '2026-02-01T00:00:00Z' } },
  });
  const { gladys, app, clock } = await setup({ devices: [device] });
  await app.gladysConnected();
  await clock.advance(5 * SECOND);
  assert.equal(statesOf(gladys, F('position')).length, 0);
});

test('a configuration saved meanwhile does not cancel the next read of it', async () => {
  let calls = 0;
  const { gladys, clock } = await setup({
    open: false,
    getConfig: (original) => {
      calls += 1;
      return calls === 2 ? Promise.reject(new Error('503')) : original();
    },
  });
  assert.equal(calls, 2);
  await gladys.fake.configUpdated({ ...CONFIG, password: 'another-one' });
  await clock.advance(6 * SECOND);
  assert.equal(calls, 3);
});

test('a counter removed from the device starts over, the others do not', async () => {
  const both = createdDevice({ features: ['odometer', 'grid_energy_total'] });
  const { gladys, mqtt, clock } = await setup({ devices: [both] });
  deliver(mqtt.last, { 'v.p.odometer': '4000000', 'v.c.kwh.grid.total': '500' });
  await clock.advance(2 * SECOND);
  await gladys.fake.deviceUpdated(createdDevice({ features: ['grid_energy_total'] }));
  await settle();
  await gladys.fake.deviceUpdated(createdDevice({ features: ['odometer', 'grid_energy_total'] }));
  await settle();
  deliver(mqtt.last, { 'v.p.odometer': '16530', 'v.c.kwh.grid.total': '10' });
  await clock.advance(12 * SECOND);
  assert.equal(gladys.fake.lastState(F('odometer')), 16530);
  assert.equal(gladys.fake.lastState(F('grid_energy_total')), 500);
});

// --- Secrets -------------------------------------------------------------------------------

test('no password, user, plate, prefix, VIN nor position in the logs, /data, statuses', async () => {
  const config = { ...POSITION_ON, topic_prefix: BASE };
  const device = createdDevice({ features: FEATURE_KEYS });
  const { gladys, mqtt, clock, store, logger } = await setup({ config, devices: [device] });
  const statuses = [];
  const original = gladys.setConnectionStatus.bind(gladys);
  gladys.setConnectionStatus = (connected, message) => {
    statuses.push(message);
    return original(connected, message);
  };
  mqtt.last.subscribe = (topics, options, callback) =>
    callback(new Error(`Invalid topic ${topics}`));
  deliver(mqtt.last);
  deliver(mqtt.last, { 'v.p.odometer': '1', 'v.b.soc': 'x'.repeat(3000) });
  await clock.advance(MINUTE);
  mqtt.last.close();
  mqtt.last.open();
  mqtt.last.emit('error', new Error(`connect mqtt://gladys:${PASSWORD}@h`));
  mqtt.last.refuse(5);
  await settle();
  const all = JSON.stringify([logger.lines, statuses, store.data]);
  assert.ok(logger.lines.length > 2 && statuses.length > 2);
  for (const secret of [PASSWORD, USER, PLATE, VIN, '48.8', '2.294', 'ovms/jane']) {
    assert.ok(!all.includes(secret), secret);
  }
  assert.deepEqual(Object.keys(store.data).sort(), ['pause', 'refused', 'salt']);
});
