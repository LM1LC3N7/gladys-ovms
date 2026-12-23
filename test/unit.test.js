// -----------------------------------------------------------------------------
// The pure parts: configuration, topics and payloads, ids and marks, the MQTT
// size guard, the publisher budget, the /data memory.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsPromises from 'node:fs/promises';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHARGING,
  FEATURES,
  coordinate,
  metricsFor,
  parseTopic,
  parseType,
  roundedPosition,
  strictNumber,
  topicOf,
} from '../src/car.js';
import { normalizeConfig, parseBrokerUrl, parsePrefix } from '../src/config.js';
import { TIMINGS } from '../src/constants.js';
import { age } from '../src/i18n.js';
import { refusedMark, sameMark, vehicleId } from '../src/identity.js';
import { MAX_PACKET, PacketGuard, errorReason, isRefusal } from '../src/mqtt.js';
import { StatePublisher } from '../src/publisher.js';
import { fileStore, normalizeMemory, serializeMemory, unansweredWait } from '../src/store.js';
import { SALT } from './helpers/app.js';
import { testClock } from './helpers/clock.js';

test('broker address: completed, bounded, never credentials inside', () => {
  assert.deepEqual(parseBrokerUrl('192.168.1.20'), {
    url: 'mqtt://192.168.1.20',
    host: '192.168.1.20',
    port: 1883,
    tls: false,
  });
  assert.equal(parseBrokerUrl('mqtts://broker.lan').port, 8883);
  assert.equal(parseBrokerUrl('mqtt://[fd00::1]:1884').host, 'fd00::1');
  assert.equal(parseBrokerUrl('ssl://b:8884').tls, true);
  for (const [raw, error] of [
    ['', 'empty'],
    [undefined, 'empty'],
    ['http://b', 'invalid'],
    ['ws://b', 'invalid'],
    ['mqtt://b/path', 'invalid'],
    ['mqtt://u:p@b', 'credentials'],
    ['0.0.0.0', 'invalid'],
    ['224.0.0.1', 'invalid'],
    ['255.255.255.255', 'invalid'],
    ['b\r\nc', 'invalid'],
    ['x'.repeat(301), 'invalid'],
  ]) {
    assert.equal(parseBrokerUrl(raw).error, error, String(raw));
  }
});

test('topic prefix: exactly what the module has, never a wildcard', () => {
  assert.deepEqual(parsePrefix(''), { prefix: undefined });
  assert.deepEqual(parsePrefix(undefined), { prefix: undefined });
  assert.deepEqual(parsePrefix(' my-car/ '), { prefix: 'my-car/' });
  assert.deepEqual(parsePrefix('my car'), { prefix: 'my car' }, 'no slash added');
  for (const bad of ['a/+/', '#', '$SYS/', 'a\u0000b', 'x'.repeat(201)]) {
    assert.equal(parsePrefix(bad).error, 'prefix', bad.slice(0, 10));
  }
  const auto = normalizeConfig({ broker_url: 'b' });
  assert.equal(topicOf(auto, 'v.b.soc'), 'ovms/+/+/metric/v/b/soc');
  const own = normalizeConfig({ broker_url: 'b', topic_prefix: 'ovms' });
  assert.equal(topicOf(own, 'v.b.soc'), 'ovmsmetric/v/b/soc', 'as the module writes it');
});

test('configuration: safe defaults, strict booleans, no password without user', () => {
  const c = normalizeConfig({ broker_url: 'b' });
  assert.equal(c.publishPosition, false);
  assert.equal(c.verifyCertificate, true);
  assert.equal(normalizeConfig({ broker_url: 'b', publish_position: 1 }).publishPosition, false);
  assert.equal(
    normalizeConfig({ broker_url: 'b', publish_position: 'true' }).publishPosition,
    true,
  );
  assert.equal(normalizeConfig({ broker_url: 'b', verify_certificate: 0 }).verifyCertificate, true);
  assert.equal(
    normalizeConfig({ broker_url: 'b', password: 'p' }).problem,
    'password_without_user',
  );
  assert.equal(
    normalizeConfig({ broker_url: 'b', username: 'u', password: 'p\n' }).problem,
    'control',
  );
  assert.equal(normalizeConfig(null).problem, 'empty');
});

test('topics: the base before "metric/", the same whether the prefix is typed or not', () => {
  const auto = normalizeConfig({ broker_url: 'b' });
  const typed = normalizeConfig({ broker_url: 'b', topic_prefix: 'ovms/u/v/' });
  const expected = { base: 'ovms/u/v/', metric: 'v.b.range.est' };
  assert.deepEqual(parseTopic('ovms/u/v/metric/v/b/range/est', auto), expected);
  assert.deepEqual(parseTopic('ovms/u/v/metric/v/b/range/est', typed), expected);
  for (const topic of ['ovms/u/metric/v/b/soc', 'ovms/u//metric/v', 'ovms/u/v/notify/x', 'x', 7]) {
    assert.equal(parseTopic(topic, auto), undefined, String(topic));
  }
  assert.equal(parseTopic('ovms/u/w/metric/v/b/soc', typed), undefined);
});

test('topics: a module without a user publishes on ovms//<vehicle id>/, one base per vehicle', () => {
  const auto = normalizeConfig({ broker_url: 'b' });
  const typed = normalizeConfig({ broker_url: 'b', topic_prefix: 'ovms//A/' });
  const expected = { base: 'ovms//A/', metric: 'v.b.soc' };
  assert.deepEqual(parseTopic('ovms//A/metric/v/b/soc', auto), expected);
  assert.deepEqual(parseTopic('ovms//A/metric/v/b/soc', typed), expected);
  const bases = ['ovms//A/', 'ovms//B/', 'ovms/u/A/'];
  assert.deepEqual(
    bases.map((base) => parseTopic(`${base}metric/v/b/soc`, auto)?.base),
    bases,
  );
});

test('asked for: neither the VIN, the place, the speed, nor the position unless allowed', () => {
  const off = metricsFor({ publishPosition: false });
  const on = metricsFor({ publishPosition: true });
  assert.deepEqual(
    off.filter((m) => m.startsWith('v.p.')),
    ['v.p.odometer'],
  );
  assert.deepEqual(
    on.filter((m) => !off.includes(m)),
    ['v.p.latitude', 'v.p.longitude'],
  );
  assert.ok(!on.some((m) => /vin|location|speed|^m\./.test(m)));
  assert.equal(new Set(on).size, on.length);
});

test('numbers: strict, never "" read as 0; the exponent OVMS writes is read', () => {
  assert.equal(strictNumber('2.05'), 2.05);
  assert.equal(strictNumber('-9'), -9);
  assert.equal(strictNumber('1.23457e+06'), 1234570);
  for (const bad of ['', ' ', '0x10', ' 1', '1 ', '1,5', 'nan', 'inf', '-inf', '.5', '5.', '1e3']) {
    assert.equal(strictNumber(bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(FEATURES.battery_level.parse('88.46'), { state: 88.5 });
  assert.equal(FEATURES.battery_level.parse('101'), undefined);
  assert.deepEqual(FEATURES.battery_power.parse('-6.6'), { state: -6.6 }, 'charging');
  assert.ok(Object.is(FEATURES.battery_power.parse('-0.0001').state, 0), 'never -0');
  assert.deepEqual(FEATURES.outside_temperature.parse('-12.5'), { state: -12.5 });
  assert.deepEqual(FEATURES.locked.parse('yes'), { state: 1 });
  assert.deepEqual(FEATURES.locked.parse('no'), { state: 0 });
  for (const bad of ['Yes', 'true', '1', '']) {
    assert.equal(FEATURES.locked.parse(bad), undefined, bad);
  }
  assert.deepEqual(FEATURES.charge_time_remaining.parse('95'), { state: 95 });
  assert.equal(FEATURES.charge_time_remaining.parse('-1'), undefined);
});

test('a zero that means "unknown" is not shown', () => {
  for (const key of ['battery_health', 'auxiliary_voltage', 'charge_limit']) {
    assert.equal(FEATURES[key].parse('0'), undefined, key);
  }
  assert.deepEqual(FEATURES.battery_level.parse('0'), { state: 0 }, 'an empty battery is real');
});

test('tyres: kPa to bar, front left, front right, rear left, rear right; four or nothing', () => {
  const read = (text) =>
    ['front_left', 'front_right', 'rear_left', 'rear_right'].map(
      (w) => FEATURES[`tyre_${w}`].parse(text)?.state,
    );
  assert.deepEqual(read('250,251.5,240,241'), [2.5, 2.52, 2.4, 2.41]);
  assert.deepEqual(read('250,0,,241'), [2.5, undefined, undefined, 2.41]);
  assert.deepEqual(read('250,240'), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(read('1,2,3,4,5'), [undefined, undefined, undefined, undefined]);
});

test('charging states: the seven of OVMS, nothing for another one', () => {
  const expected = {
    charging: CHARGING.CHARGING,
    topoff: CHARGING.CHARGING,
    heating: CHARGING.EV_CONNECTED,
    prepare: CHARGING.EV_CONNECTED,
    timerwait: CHARGING.EV_CONNECTED,
    stopped: CHARGING.PAUSED_BY_VEHICLE,
    done: CHARGING.IDLE,
  };
  for (const [text, state] of Object.entries(expected)) {
    assert.deepEqual(FEATURES.charging_state.parse(text), { state }, text);
  }
  assert.equal(FEATURES.charging_state.parse('toString'), undefined);
});

test('position: rounded to 3 decimals, invalid or absent refused', () => {
  assert.deepEqual(roundedPosition(35.278131, 29.744801), { text: '35.278, 29.745' });
  assert.deepEqual(roundedPosition(-0.0001, -0.0004), { text: '0.000, 0.000' });
  assert.equal(roundedPosition(0, 0), undefined, 'no GPS yet');
  assert.equal(roundedPosition(48.8, undefined), undefined);
  assert.equal(coordinate('90.1', 90), undefined);
  assert.equal(coordinate('', 90), undefined);
  assert.equal(coordinate('-2.29', 180), -2.29);
});

test('vehicle type: a short code', () => {
  assert.equal(parseType('NL'), 'NL');
  for (const bad of ['', 'a b', '<b>', 'x'.repeat(21)]) {
    assert.equal(parseType(bad), undefined, bad);
  }
});

test('ids: salted, stable, never the user name nor the vehicle id', () => {
  const id = vehicleId(SALT, 'ovms/u/AB-123-CD/');
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(vehicleId(SALT, 'ovms/u/AB-123-CD/'), id);
  assert.notEqual(vehicleId('ff'.repeat(16), 'ovms/u/AB-123-CD/'), id, 'the salt counts');
  assert.notEqual(vehicleId(SALT, 'ovms/u/AB-124-CD/'), id);
});

test('refused mark: two bytes, so a brute force is left with many candidates', () => {
  const key = (word) => JSON.stringify(['mqtt://b', 'u', word]);
  const mark = refusedMark(SALT, key('secret'));
  assert.equal(mark.length, 2);
  assert.ok(mark.every((b) => Number.isInteger(b) && b >= 0 && b <= 255));
  assert.ok(sameMark(mark, refusedMark(SALT, key('secret'))));
  assert.ok(!sameMark(null, mark));
  let left = 0;
  for (let i = 0; i < 300_000; i += 1) {
    left += sameMark(mark, refusedMark(SALT, key(`w${i}`))) ? 1 : 0;
  }
  // 300000 / 65536 = 4.6 expected: the file never singles out a password.
  assert.ok(left >= 1 && left <= 20, `${left} candidates left`);
});

test('PacketGuard: a packet announced over the limit cuts before it is read', async () => {
  const guard = new PacketGuard(1024);
  const out = [];
  guard.on('data', (c) => out.push(c));
  const errors = [];
  guard.on('error', (e) => errors.push(e));
  // A small PUBLISH, then a header announcing 2 MB: the small one passes, then the cut.
  const small = Buffer.from([0x30, 0x03, 0x00, 0x01, 0x61]);
  const big = Buffer.from([0x30, 0x80, 0x80, 0x80, 0x01]);
  guard.write(Buffer.concat([small, big]));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(Buffer.concat(out), small);
  assert.equal(errors[0]?.code, 'PACKET_TOO_LARGE');
  assert.equal(MAX_PACKET, 64 * 1024);
});

test('PacketGuard: split headers and bodies are followed across chunks', async () => {
  const guard = new PacketGuard(1024);
  const out = [];
  guard.on('data', (c) => out.push(c));
  const errors = [];
  guard.on('error', (e) => errors.push(e));
  const body = Buffer.alloc(200, 1);
  const packet = Buffer.concat([Buffer.from([0x30, 0xc8, 0x01]), body]);
  for (let i = 0; i < packet.length; i += 7) {
    guard.write(packet.subarray(i, i + 7));
  }
  guard.write(Buffer.from([0x30, 0xff]));
  guard.write(Buffer.from([0xff, 0xff, 0xff]));
  await new Promise((r) => setImmediate(r));
  assert.equal(Buffer.concat(out).length, packet.length + 2);
  assert.equal(errors[0]?.code, 'PACKET_TOO_LARGE', 'malformed length');
});

test('errors: readable, never a password', () => {
  assert.equal(errorReason({ code: 5 }), 'not authorized');
  assert.equal(errorReason({ code: 'ECONNREFUSED' }), 'ECONNREFUSED');
  assert.equal(
    errorReason(new Error('connect mqtt://user:S3cret@host failed')),
    'connect mqtt://host failed',
  );
  assert.ok(isRefusal({ code: 4 }) && isRefusal({ code: 135 }) && !isRefusal({ code: 3 }));
});

test('publisher: budget per minute and spacing on the monotonic clock', async () => {
  const clock = testClock();
  const sent = [];
  const gladys = {
    publishChangedStates: async (batch) => {
      sent.push(...batch);
      return { count: batch.length };
    },
  };
  const p = new StatePublisher({
    gladys,
    logger: console,
    monotonic: clock.monotonic,
    timers: clock.timers,
    budget: 5,
  });
  p.start();
  for (let i = 0; i < 10; i += 1) {
    p.push(`f${i}`, { state: i });
  }
  await clock.advance(1000);
  assert.equal(sent.length, 5, 'the budget');
  await clock.advance(30_000);
  assert.equal(sent.length, 5, 'still within the minute');
  await clock.advance(31_000);
  assert.equal(sent.length, 10);
  // A measurement: at most one per measurementInterval (once the minute is over).
  await clock.advance(61_000);
  p.push('m', { state: 1 }, { throttle: true });
  await clock.advance(1000);
  p.push('m', { state: 2 }, { throttle: true });
  await clock.advance(1000);
  assert.equal(sent.filter((s) => s.device_feature_external_id === 'm').length, 1);
  await clock.advance(TIMINGS.measurementInterval);
  assert.equal(sent.filter((s) => s.device_feature_external_id === 'm').length, 2);
  p.stop();
  assert.equal(clock.pending, 0);
});

test('publisher: a failed send keeps the values, waits, warns once', async () => {
  const clock = testClock();
  let fail = true;
  const sent = [];
  const warnings = [];
  let calls = 0;
  const gladys = {
    publishChangedStates: async (batch) => {
      calls += 1;
      if (fail) {
        throw new Error('503');
      }
      sent.push(...batch);
      return { count: batch.length };
    },
  };
  const p = new StatePublisher({
    gladys,
    logger: { warn: (m) => warnings.push(m) },
    monotonic: clock.monotonic,
    timers: clock.timers,
    budget: 100,
  });
  p.start();
  p.push('a', { state: 1 });
  p.push('b', { state: 1 });
  await clock.advance(1000);
  p.push('a', { state: 2 });
  // Gladys down for 20 s: tries spaced 5 s, 10 s..., one warning.
  await clock.advance(20_000);
  assert.ok(warnings.length === 1, `${warnings.length} warnings`);
  assert.ok(calls <= 4, `${calls} tries in 21 s: spaced 5 s, 10 s, 20 s`);
  fail = false;
  await clock.advance(30_000);
  assert.deepEqual(
    sent.map((s) => [s.device_feature_external_id, s.state]).sort(),
    [
      ['a', 2],
      ['b', 1],
    ],
    'every value kept, the newer one wins',
  );
  p.stop();
});

test('publisher: a value arriving during a send that fails is not overwritten', async () => {
  const clock = testClock();
  const sent = [];
  const p = new StatePublisher({
    gladys: {
      publishChangedStates: async (batch) => {
        if (sent.length === 0) {
          p.push('a', { state: 2 });
          sent.push('failed');
          throw new Error('503');
        }
        sent.push(batch[0].state);
      },
    },
    logger: { warn: () => {} },
    monotonic: clock.monotonic,
    timers: clock.timers,
  });
  p.start();
  p.push('a', { state: 1 });
  await clock.advance(10_000);
  p.stop();
  assert.deepEqual(sent, ['failed', 2]);
});

test('memory: bounded, never a secret, unknown keys dropped, a salt always', () => {
  const now = Date.UTC(2026, 0, 1);
  const empty = normalizeMemory(null, now);
  assert.equal(empty.fresh, true);
  assert.match(empty.salt, /^[0-9a-f]{32}$/);
  assert.notEqual(normalizeMemory(null, now).salt, empty.salt);
  assert.deepEqual(serializeMemory(empty), {
    salt: empty.salt,
    refused: null,
    pause: { failures: 0, until: 0 },
  });
  const raw = {
    salt: SALT,
    refused: [1, 255],
    pause: { failures: 3, until: now + 365 * 86400_000 },
    password: 'x',
  };
  const m = normalizeMemory(raw, now);
  assert.equal(m.fresh, false);
  assert.deepEqual(Object.keys(serializeMemory(m)), ['salt', 'refused', 'pause']);
  assert.deepEqual(m.refused, [1, 255]);
  assert.equal(m.pause.until, now + TIMINGS.unansweredRetry.at(-1), 'capped');
  assert.equal(
    normalizeMemory({ ...raw, pause: { failures: 2, until: now - 1 } }, now).pause.until,
    0,
  );
  for (const refused of [[1], [1, 256], [1, '2'], 'ab', [1, 2, 3]]) {
    assert.equal(normalizeMemory({ ...raw, refused }, now).refused, null);
  }
  assert.equal(normalizeMemory({ ...raw, salt: 'short' }, now).refused, null, 'another salt');
  assert.equal(normalizeMemory(JSON.parse(`{"__proto__":{"salt":"${SALT}"}}`), now).fresh, true);
  assert.equal(unansweredWait(1), 15 * 60_000);
  assert.equal(unansweredWait(99), 24 * 3600_000);
});

test('file store: 0600, atomic, a broken, truncated or huge file is read as nothing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ovms-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = fileStore(path);
  assert.equal(await store.load(), null);
  await store.save({ salt: SALT });
  assert.deepEqual(await store.load(), { salt: SALT });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await writeFile(path, '{"salt":"0011');
  assert.equal(await store.load(), null, 'truncated');
  await writeFile(path, 'x'.repeat(1024 * 1024 + 1));
  let reads = 0;
  const counting = { ...fsPromises, readFile: (...a) => ((reads += 1), readFile(...a)) };
  assert.equal(await fileStore(path, counting).load(), null);
  assert.equal(reads, 0, 'over 1 MB: never read');
  // Two saves at once: the last one wins, whole.
  await Promise.all([store.save({ n: 1 }), store.save({ n: 2 })]);
  assert.deepEqual(await store.load(), { n: 2 });
});

test('file store: unreadable is not empty (EACCES, EIO, EISDIR reject)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ovms-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  await writeFile(path, '{}');
  for (const code of ['EACCES', 'EIO']) {
    const fail = async () => {
      throw Object.assign(new Error(code), { code });
    };
    await assert.rejects(fileStore(path, { ...fsPromises, stat: fail }).load(), { code });
    await assert.rejects(fileStore(path, { ...fsPromises, readFile: fail }).load(), { code });
  }
  await assert.rejects(fileStore(dir).load(), { code: 'EISDIR' });
});

test('age: seconds, minutes, hours', () => {
  assert.equal(age(5000), '5 s');
  assert.equal(age(15 * 60_000), '15 min');
  assert.equal(age(3600_000), '1 h');
  assert.equal(age(24 * 3600_000), '24 h');
});
