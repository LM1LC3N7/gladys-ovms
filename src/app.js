// -----------------------------------------------------------------------------
// The integration: one connection to the MQTT broker of the user, where the
// OVMS modules publish the metrics of their vehicle ("server V3",
// docs.openvehicles.com); each vehicle turned into a Gladys device
// (src/car.js), its values sent within the Gladys rate limit
// (src/publisher.js), the transport badge and the "Test the connection"
// button. READ ONLY: nothing is ever published on the broker (neither a
// command nor the `client/...` topics by which a module is asked for more),
// so nothing reaches a vehicle nor wakes it. index.js only wires the SDK
// handlers (src/handlers.js).
//
// Freshness (a broker keeps the last value of every topic, "retained", maybe
// from months ago, and MQTT does not say its age):
//   - a value arriving live (not retained) is sent at once;
//   - a retained value is NEVER sent: it only tells which features the
//     vehicle has (Discovery). A module sends everything again on its own
//     connection and every 20 min by default (`updatetime.sendall`);
//   - limit: a bridge between brokers relays a retained value as a live one
//     (MQTT clears the flag for an existing subscription) and nothing in the
//     message tells the difference: said in the docs;
//   - a device created later gets the live values received before, dated;
//   - a vehicle is online after a live metric, until its module is said to be
//     gone (Last Will), the broker is lost, or an hour of silence;
//   - the counters never go down: a lower value is ignored.
//
// Failures:
//   - credentials refused by the broker: the client stops for good, marked in
//     /data; other credentials or "Test the connection" try again;
//   - broker unreachable: mqtt.js tries again every 10 s, then every minute;
//   - a CONNECT with credentials closed or left unanswered twice in a row: not
//     a clear refusal, tried again after 15 min, 1 h, 6 h then every 24 h;
//   - messages bounded before they are read (src/mqtt.js);
//   - the configuration or /data unreadable: tried again, without end;
//   - a reconnection to Gladys keeps the MQTT client and the stop, and only
//     re-sends the status, the Discovery and the badges.
// Neither the topic prefix, the user name nor the vehicle id of a module is
// ever logged or shown: only the salted id of src/identity.js.
// Clocks: `now` (wall) dates the states and what /data keeps; `monotonic`
// paces everything else.
// -----------------------------------------------------------------------------

import { DEVICE_TRANSPORTS, createLogger } from '@gladysassistant/integration-sdk';
import {
  BY_METRIC,
  CONNECTED,
  FEATURES,
  LATITUDE,
  LONGITUDE,
  POSITION_METRICS,
  VEHICLE_TYPE,
  buildDevice,
  coordinate,
  metricsFor,
  parseTopic,
  parseType,
  roundedPosition,
  topicOf,
} from './car.js';
import { connectionKey, credentialsKey, normalizeConfig } from './config.js';
import { DEVICE_TYPE, LIMITS, TIMINGS } from './constants.js';
import { T, TEST, age } from './i18n.js';
import { refusedMark, sameMark, vehicleId } from './identity.js';
import { connectBroker, errorReason, isProtocolRefusal, isRefusal } from './mqtt.js';
import { StatePublisher } from './publisher.js';
import { fileStore, normalizeMemory, serializeMemory, unansweredWait } from './store.js';

const decoder = new TextDecoder('utf-8', { fatal: true });

/** The text of a payload, or undefined (too large, not UTF-8). */
function payloadText(payload) {
  if (!payload || payload.length > LIMITS.payloadBytes) {
    return undefined;
  }
  try {
    return decoder.decode(payload);
  } catch {
    return undefined;
  }
}

/** Failed connection attempts in a row before the slow pace. */
const RECONNECT_SLOW_AFTER = 3;

export class OvmsApp {
  constructor({
    gladys,
    logger = createLogger({ name: 'ovms' }),
    connect = connectBroker,
    now = Date.now,
    monotonic = () => performance.now(),
    timers = globalThis,
    store = fileStore(),
  }) {
    this.gladys = gladys;
    this.logger = logger;
    this.connect = connect;
    this.now = now;
    this.monotonic = monotonic;
    this.timers = timers;
    this.store = store;
    this.config = normalizeConfig();
    this.rawConfig = {};
    this.connKey = undefined;
    this.credKey = undefined;
    /** What /data holds (src/store.js), undefined until read AND its salt saved. */
    this.memory = undefined;
    this.dirty = false;
    /** The refused credentials, in memory only: exact, where /data has a two-byte mark. */
    this.refusedKey = undefined;
    this.markChecked = false;
    /** Monotonic time before which no connection is tried (unanswered ones). */
    this.pauseDue = 0;
    this.client = null;
    this.generation = 0;
    this.started = false;
    this.stopped = false;
    this.protocolVersion = 5;
    this.lastError = undefined;
    this.unanswered = 0;
    this.wasConnected = false;
    this.configTries = 0;
    this.resetVehicles();
    /**
     * featureId -> { value, at }: the latest value sent to Gladys. Kept across
     * restarts of the connection: the devices of Gladys in memory do not
     * follow what was sent since they were read.
     */
    this.known = new Map();
    this.created = new Set();
    this.lastStatus = undefined;
    this.lastStatusArgs = undefined;
    this.publishedDevices = undefined;
    /** deviceId -> transport key last published */
    this.transports = new Map();
    this.timersById = {};
    this.warned = new Set();
    this.lastTest = undefined;
    this.publisher = new StatePublisher({ gladys, logger, monotonic, timers });
  }

  resetVehicles() {
    /** base topic -> { id, type, liveAt (monotonic) | undefined, lat, lon, features: Set } */
    this.vehicles = new Map();
    /** base topics seen beyond LIMITS.vehicles */
    this.capped = new Set();
    /** featureId -> { value, at (wall ms) }: the latest LIVE value */
    this.latest = new Map();
  }

  // --- Memory (/data) ----------------------------------------------------------

  /** `promise`, or false after TIMINGS.storeTimeout: a slow disk never holds the rest. */
  async bounded(promise) {
    let timer;
    const answer = await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = this.timers.setTimeout(() => resolve(false), TIMINGS.storeTimeout);
      }),
    ]);
    this.timers.clearTimeout(timer);
    return answer;
  }

  /**
   * The state of /data, read once; a new salt is saved before it is used (ids
   * made from a salt that is lost would come back as other devices). False
   * when the read or that save fails or is slow: the caller tries again
   * later, nothing being connected nor written over an unreadable file. One
   * operation at a time: a slow one still running is waited for again.
   */
  async loadMemory() {
    if (this.memory) {
      return true;
    }
    this.reading ??= this.readMemory().then(
      () => {
        this.reading = undefined;
        return true;
      },
      (err) => {
        this.reading = undefined;
        const code = err?.code ?? err?.message;
        this.warnOnce(`data:${code}`, `Reading or saving /data failed: ${code}`);
        return false;
      },
    );
    return (await this.bounded(this.reading)) || Boolean(this.memory);
  }

  async readMemory() {
    const { fresh, ...memory } = normalizeMemory(await this.store.load(), this.now());
    if (fresh) {
      await this.store.save(serializeMemory(memory));
    }
    this.memory = memory;
    const left = memory.pause.until - this.now();
    this.pauseDue = left > 0 ? this.monotonic() + left : 0;
  }

  /** Saved now if /data answers, else tried again every minute (`tick`). */
  async saveMemory() {
    this.dirty = true;
    this.saving ??= this.writeMemory().finally(() => {
      this.saving = undefined;
    });
    await this.bounded(this.saving);
  }

  async writeMemory() {
    while (this.dirty) {
      this.dirty = false;
      try {
        await this.store.save(serializeMemory(this.memory));
      } catch (err) {
        this.dirty = true;
        const code = err?.code ?? err?.message;
        this.warnOnce(`save:${code}`, `Saving the state in /data failed: ${code}`);
        return;
      }
    }
  }

  /** The stop and the pause are over: credentials accepted, or new ones. */
  async forgetFailures() {
    this.refusedKey = undefined;
    this.pauseDue = 0;
    if (this.memory && (this.memory.refused || this.memory.pause.failures > 0)) {
      this.memory.refused = null;
      this.memory.pause = { failures: 0, until: 0 };
      await this.saveMemory();
    }
  }

  // --- Timers ------------------------------------------------------------------

  later(name, delay, fn) {
    this.timers.clearTimeout(this.timersById[name]);
    const generation = this.generation;
    this.timersById[name] = this.timers.setTimeout(() => {
      this.timersById[name] = undefined;
      if (generation === this.generation && !this.stopped) {
        Promise.resolve()
          .then(fn)
          .catch((err) => this.logger.error(`${name} failed: ${err.message}`));
      }
    }, delay);
  }

  /** Every timer, but the retry of the configuration read unless `all` (the final stop). */
  clearTimers({ all = true } = {}) {
    const kept = all ? undefined : this.timersById.getConfig;
    for (const [name, id] of Object.entries(this.timersById)) {
      if (name !== 'getConfig' || all) {
        this.timers.clearTimeout(id);
      }
    }
    this.timersById = kept === undefined ? {} : { getConfig: kept };
  }

  // --- Lifecycle -----------------------------------------------------------------

  /**
   * Gladys (re)connected: the configuration read (tried again, spaced,
   * without end, while Gladys does not answer), then the status, the
   * Discovery and the badges again, the MQTT client kept when nothing changed.
   */
  async gladysConnected() {
    if (this.stopped) {
      return;
    }
    this.timers.clearTimeout(this.timersById.getConfig);
    let raw;
    try {
      raw = await this.gladys.getConfig();
    } catch (err) {
      if (this.stopped) {
        return;
      }
      const retry = TIMINGS.configRetry;
      const wait = retry[Math.min(this.configTries, retry.length - 1)];
      this.configTries += 1;
      this.logger.warn(`Reading the configuration failed: ${err.message}`);
      await this.setStatus(false, T.configUnread(age(wait)), { force: true, remember: false });
      // Its own timer, outside the generations: only the final stop cancels
      // it (clearTimers keeps it), a start() meanwhile never does.
      this.timersById.getConfig = this.timers.setTimeout(() => {
        this.timersById.getConfig = undefined;
        this.gladysConnected().catch((e) => this.logger.error(`getConfig: ${e.message}`));
      }, wait);
      return;
    }
    if (this.stopped) {
      return;
    }
    this.configTries = 0;
    await this.refreshDevices();
    const next = normalizeConfig(raw);
    if (this.started && connectionKey(next) === this.connKey) {
      await this.applySoft(next, raw);
      await this.eraseDisallowed();
      this.publishedDevices = undefined;
      this.transports.clear();
      // The last status again (it was lost with Gladys), then what is known now.
      if (this.lastStatusArgs) {
        await this.setStatus(...this.lastStatusArgs, { force: true });
      }
      await this.updateStatus();
      await this.rebuild({ force: true });
      return;
    }
    await this.start(raw);
  }

  /** Saved by the user: options apply at once; a new broker, prefix or credentials reconnect. */
  async configUpdated(raw) {
    const next = normalizeConfig(raw);
    if (this.started && connectionKey(next) === this.connKey) {
      await this.applySoft(next, raw);
      await this.rebuild();
      await this.updateStatus();
      return;
    }
    await this.start(raw);
  }

  /** The options that need no reconnection: language and position. */
  async applySoft(next, raw) {
    const before = this.config.publishPosition;
    this.rawConfig = raw ?? {};
    this.config = next;
    if (before === next.publishPosition) {
      return;
    }
    const topics = POSITION_METRICS.map((metric) => topicOf(next, metric));
    if (next.publishPosition) {
      this.subscribe(topics);
      return;
    }
    if (this.client?.connected) {
      this.client.unsubscribe(topics);
    }
    await this.withdrawPosition();
  }

  /**
   * The position is off: what was read is dropped, nothing more is sent, and
   * the value Gladys shows is erased (''), also when the option was turned
   * off while the integration was not running: called at every start and
   * every connection to Gladys. Idempotent.
   */
  async withdrawPosition() {
    for (const vehicle of this.vehicles.values()) {
      vehicle.features.delete('position');
      vehicle.lat = undefined;
      vehicle.lon = undefined;
      const id = this.featureId(vehicle, 'position');
      this.latest.delete(id);
      this.publisher.pending.delete(id);
    }
    for (const id of this.gladysFeatures?.keys() ?? []) {
      if (!id.startsWith(this.gladys.externalId(`${DEVICE_TYPE}:`)) || !id.endsWith(':position')) {
        continue;
      }
      const known = this.knownOf(id);
      if (known && known.value.text !== '') {
        this.publisher.push(id, { text: '' });
        this.known.set(id, { value: { text: '' }, at: this.now() });
      }
    }
  }

  async eraseDisallowed() {
    if (!this.config.publishPosition) {
      await this.withdrawPosition();
    }
  }

  subscribe(topics) {
    if (!this.client?.connected) {
      return;
    }
    this.client.subscribe(topics, { qos: 0 }, (err) => {
      if (err) {
        // Never its message: it may quote the topic.
        this.logger.warn(`Subscription failed (${err.code ?? 'refused by the broker'})`);
      }
    });
  }

  isOurs(device) {
    return (
      typeof device?.external_id === 'string' &&
      device.external_id.startsWith(this.gladys.externalId(`${DEVICE_TYPE}:`))
    );
  }

  async start(raw = {}) {
    if (this.stopped) {
      return;
    }
    this.stop({ final: false });
    const generation = this.generation;
    this.started = true;
    this.rawConfig = raw ?? {};
    this.config = normalizeConfig(raw);
    this.connKey = connectionKey(this.config);
    this.wasConnected = false;
    this.protocolVersion = 5;
    this.lastError = undefined;
    this.unanswered = 0;
    this.failedAttempts = 0;
    this.resetVehicles();
    this.publishedDevices = undefined;
    this.transports.clear();
    // What was still waiting never reached Gladys.
    for (const id of this.publisher.pending.keys()) {
      this.known.delete(id);
    }
    this.publisher.clear();
    // The devices Gladys sent with its last synchronization: the values of
    // the created features go out even if the configuration read failed.
    this.refreshCreated();
    // Gladys is reached whatever the broker does: the erasure below leaves
    // even while the broker is stopped or unreachable.
    this.publisher.start();
    this.ticking = this.timers.setInterval(() => this.tick(), TIMINGS.tick);
    await this.eraseDisallowed();
    if (this.config.problem) {
      await this.setStatus(false, T.problem(this.config.problem));
      return;
    }
    const loaded = await this.loadMemory();
    if (generation !== this.generation) {
      return;
    }
    if (!loaded) {
      this.later('memory', TIMINGS.storeRetry, () => this.start(this.rawConfig));
      await this.setStatus(false, T.dataUnreadable(age(TIMINGS.storeRetry)));
      return;
    }
    const credentials = credentialsKey(this.config);
    if (!this.markChecked) {
      // The first credentials since the start of the container: refused before it?
      this.markChecked = true;
      if (sameMark(this.memory.refused, refusedMark(this.memory.salt, credentials))) {
        this.refusedKey = credentials;
      }
    }
    if (this.credKey !== undefined && credentials !== this.credKey) {
      await this.forgetFailures();
      if (generation !== this.generation) {
        return;
      }
    }
    this.credKey = credentials;
    if (credentials === this.refusedKey) {
      await this.setStatus(false, T.stopped);
      return;
    }
    const wait = this.pauseDue - this.monotonic();
    if (wait > 0 && this.hasCredentials()) {
      this.later('pause', wait, () => this.connectNow());
      await this.setStatus(false, T.unanswered(age(wait)));
      return;
    }
    await this.connectNow();
  }

  /** Every minute: the vehicles gone silent, and a save of /data that failed. */
  tick() {
    const now = this.monotonic();
    const silent = [...this.vehicles.values()].filter(
      (v) => v.liveAt !== undefined && now - v.liveAt >= TIMINGS.liveFor,
    );
    this.goOffline(silent);
    if (this.dirty) {
      this.saveMemory().catch(() => {});
    }
  }

  async connectNow() {
    const generation = this.generation;
    await this.setStatus(false, T.connecting);
    if (generation !== this.generation) {
      return;
    }
    // A CONNECT left without CONNACK, armed once the transport opened (only
    // then may the credentials have left), cleared by a CONNACK.
    const UNANSWERED = 'the broker closed the connection without answering';
    let pending;
    let opened = false;
    const hooks = {
      onAttempt: () => {
        pending = undefined;
        opened = false;
      },
      onOpen: () => {
        opened = true;
        pending = UNANSWERED;
      },
    };
    let client;
    try {
      client = this.connect(this.config, { protocolVersion: this.protocolVersion, ...hooks });
    } catch (err) {
      this.lastError = errorReason(err);
      await this.setStatus(false, T.unreachable(this.lastError));
      return;
    }
    this.client = client;
    const current = () => generation === this.generation && this.client === client;
    // The reconnection pace: 10 s, then 60 s after RECONNECT_SLOW_AFTER failed
    // attempts in a row (a wrong address, a broker down for the night).
    let fastPeriod = client.options?.reconnectPeriod;
    this.retryPeriod = fastPeriod ?? TIMINGS.reconnectPeriod;
    client.on('packetreceive', (packet) => {
      if (packet?.cmd === 'connack') {
        pending = undefined;
      }
    });
    client.on('connect', () => {
      if (current()) {
        this.unanswered = 0;
        this.lastError = undefined;
        this.failedAttempts = 0;
        if (client.options && fastPeriod !== undefined) {
          client.options.reconnectPeriod = fastPeriod;
        }
        this.onConnect().catch((err) => this.logger.error(`After connection: ${err.message}`));
      }
    });
    client.on('message', (topic, payload, packet) => {
      if (current()) {
        try {
          this.onMessage(topic, payload, packet);
        } catch (err) {
          // One odd message never stops the others.
          this.warnOnce(`message:${err.message}`, `A message was ignored: ${err.message}`);
        }
      }
    });
    client.on('error', (err) => {
      if (!current()) {
        return;
      }
      let reason = errorReason(err);
      if (err?.message === 'connack timeout' && !opened) {
        reason = 'no answer from the broker at the network level';
      }
      this.lastError = reason;
      if (isRefusal(err)) {
        this.onRefused(reason).catch((e) => this.logger.error(`After a refusal: ${e.message}`));
        return;
      }
      if (isProtocolRefusal(err) && this.protocolVersion === 5) {
        this.onProtocolRefused().catch((e) => this.logger.error(`MQTT 3.1.1: ${e.message}`));
        return;
      }
      if (err?.message === 'connack timeout' && pending) {
        pending = 'no answer from the broker to the connection';
      }
      this.warnOnce(`broker:${reason}`, `MQTT broker: ${reason}`);
      this.setStatus(false, T.unreachable(reason, age(this.retryPeriod)));
    });
    client.on('close', () => {
      if (!current()) {
        return;
      }
      if (!this.wasConnected) {
        this.failedAttempts += 1;
        if (this.failedAttempts >= RECONNECT_SLOW_AFTER && client.options) {
          fastPeriod ??= client.options.reconnectPeriod;
          client.options.reconnectPeriod = TIMINGS.reconnectSlow;
          this.retryPeriod = TIMINGS.reconnectSlow;
        }
      }
      if (pending) {
        const reason = pending;
        pending = undefined;
        this.onUnanswered(reason).catch((e) => this.logger.error(`Unanswered: ${e.message}`));
        return;
      }
      if (this.wasConnected) {
        this.wasConnected = false;
        this.timers.clearTimeout(this.timersById.noData);
        this.timersById.noData = undefined;
        // What happens to the vehicles is no longer known.
        this.goOffline([...this.vehicles.values()]);
        this.setStatus(
          false,
          this.lastError ? T.unreachable(this.lastError, age(this.retryPeriod)) : T.lost,
        );
      }
    });
  }

  /**
   * A CONNECT closed or left unanswered. With credentials, twice in a row:
   * maybe a refusal by a broker that does not say so (or a proxy in front of
   * a stopped one), so the next tries are spaced, and that is persisted.
   */
  async onUnanswered(reason) {
    this.lastError = reason;
    this.unanswered += 1;
    this.warnOnce(`broker:${reason}`, `MQTT broker: ${reason}`);
    if (!this.hasCredentials() || this.unanswered < 2) {
      await this.setStatus(false, T.unreachable(reason, age(this.retryPeriod)));
      return;
    }
    this.unanswered = 0;
    this.endClient();
    const failures = this.memory.pause.failures + 1;
    const wait = unansweredWait(failures);
    this.memory.pause = { failures, until: this.now() + wait };
    this.pauseDue = this.monotonic() + wait;
    this.later('pause', wait, () => this.connectNow());
    await Promise.all([this.setStatus(false, T.unanswered(age(wait))), this.saveMemory()]);
  }

  hasCredentials() {
    return Boolean(this.config.username || this.config.password);
  }

  /** The broker does not speak MQTT 5: 3.1.1, with the size guard of src/mqtt.js only. */
  async onProtocolRefused() {
    this.logger.warn('The MQTT broker does not support MQTT 5: using MQTT 3.1.1');
    this.endClient();
    this.protocolVersion = 4;
    await this.connectNow();
  }

  /** The broker refused the credentials: stopped, they are not sent again by themselves. */
  async onRefused(reason) {
    this.logger.warn(`MQTT broker refused the connection: ${reason}`);
    this.endClient();
    this.timers.clearTimeout(this.timersById.pause);
    this.refusedKey = this.credKey;
    this.pauseDue = 0;
    this.memory.refused = refusedMark(this.memory.salt, this.credKey);
    this.memory.pause = { failures: 0, until: 0 };
    await Promise.all([this.setStatus(false, T.refused(reason)), this.saveMemory()]);
  }

  endClient() {
    if (this.client) {
      this.client.removeAllListeners?.();
      this.client.on?.('error', () => {});
      this.client.end(true);
      this.client = null;
    }
  }

  /** `final`: the container stops (handleShutdown); otherwise a restart follows. */
  stop({ final = true } = {}) {
    this.generation += 1;
    this.clearTimers({ all: final });
    this.timers.clearInterval(this.ticking);
    this.publisher.stop();
    this.endClient();
    if (final) {
      this.stopped = true;
    }
  }

  /** `remember: false`: a passing status, not the one sent again after a reconnection. */
  async setStatus(connected, message, { force = false, remember = true } = {}) {
    const key = JSON.stringify([connected, message ?? null]);
    if (!force && key === this.lastStatus) {
      return;
    }
    this.lastStatus = key;
    if (remember) {
      this.lastStatusArgs = [connected, message];
    }
    await this.gladys
      .setConnectionStatus(connected, message)
      .catch((err) => this.logger.warn(`setConnectionStatus failed: ${err.message}`));
  }

  warnOnce(key, message) {
    if (this.warned.size < 200 && !this.warned.has(key)) {
      this.warned.add(key);
      this.logger.warn(message);
    }
  }

  async onConnect() {
    const generation = this.generation;
    this.logger.info(
      `Connected to the MQTT broker ${this.config.brokerUrl} (MQTT ${this.protocolVersion === 5 ? '5' : '3.1.1'})`,
    );
    this.wasConnected = true;
    // A clean session: subscribe again; the broker sends the retained values.
    this.subscribe(metricsFor(this.config).map((metric) => topicOf(this.config, metric)));
    this.later('noData', TIMINGS.noDataAfter, () => this.updateStatus());
    await this.updateStatus();
    await this.forgetFailures();
    if (generation === this.generation) {
      await this.publishAllTransports();
    }
  }

  /** The status from what is known now. */
  async updateStatus() {
    if (this.config.problem) {
      return this.setStatus(false, T.problem(this.config.problem));
    }
    if (!this.client?.connected) {
      return undefined;
    }
    const total = this.vehicles.size;
    if (total === 0) {
      const custom = this.config.prefix !== undefined;
      return this.setStatus(
        false,
        this.timersById.noData === undefined ? T.noData(custom) : T.waiting(custom),
      );
    }
    const online = [...this.vehicles.values()].filter((v) => v.liveAt !== undefined).length;
    const notes = { capped: this.capped.size, protocol3: this.protocolVersion !== 5 };
    // Retained values alone do not prove that a module still sends.
    return online === 0
      ? this.setStatus(false, T.silent(total, notes))
      : this.setStatus(true, T.connected(online, total, notes));
  }

  // --- Messages --------------------------------------------------------------------

  featureId(vehicle, key) {
    return this.gladys.externalIds(DEVICE_TYPE, vehicle.id).feature(key);
  }

  vehicleOf(base) {
    let vehicle = this.vehicles.get(base);
    if (vehicle) {
      return vehicle;
    }
    if (this.vehicles.size >= LIMITS.vehicles) {
      if (this.capped.size < 1000 && !this.capped.has(base)) {
        this.capped.add(base);
        this.updateStatus().catch(() => {});
      }
      return undefined;
    }
    vehicle = {
      id: vehicleId(this.memory.salt, base),
      type: undefined,
      liveAt: undefined,
      lat: undefined,
      lon: undefined,
      features: new Set(),
    };
    this.vehicles.set(base, vehicle);
    this.scheduleRebuild();
    return vehicle;
  }

  onMessage(topic, payload, packet) {
    const info = parseTopic(topic, this.config);
    if (!info) {
      return;
    }
    const { base, metric } = info;
    const isPosition = metric === LATITUDE || metric === LONGITUDE;
    const keys = BY_METRIC.get(metric) ?? [];
    if (keys.length === 0 && metric !== CONNECTED && metric !== VEHICLE_TYPE && !isPosition) {
      return;
    }
    if (isPosition && !this.config.publishPosition) {
      // Still on its way when the option was turned off: never kept.
      return;
    }
    const text = payloadText(payload);
    if (text === undefined) {
      this.warnOnce(`payload:${metric}`, `A value of ${metric} was ignored (size, encoding)`);
      return;
    }
    if (text === '') {
      // Not known by the module, or a retained message being cleared.
      return;
    }
    const vehicle = this.vehicleOf(base);
    if (!vehicle) {
      return;
    }
    this.timers.clearTimeout(this.timersById.noData);
    this.timersById.noData = undefined;
    if (metric === CONNECTED) {
      if (text === 'no') {
        this.goOffline([vehicle]);
      }
      // "yes" may be a retained word of a module long gone: only its metrics count.
      return;
    }
    const live = packet?.retain !== true;
    if (live) {
      this.markLive(vehicle);
    }
    if (metric === VEHICLE_TYPE) {
      const type = parseType(text);
      if (type !== undefined && type !== vehicle.type) {
        vehicle.type = type;
        this.scheduleRebuild();
      }
      return;
    }
    if (isPosition) {
      this.onCoordinate(vehicle, metric, text, live);
      return;
    }
    for (const key of keys) {
      this.record(vehicle, key, FEATURES[key].parse(text), live);
    }
  }

  markLive(vehicle) {
    const wasOnline = vehicle.liveAt !== undefined;
    vehicle.liveAt = this.monotonic();
    if (!wasOnline) {
      this.updateStatus().catch(() => {});
      this.publishAllTransports().catch(() => {});
    }
  }

  /** Those vehicles no longer send: their badge, the status, and half a position forgotten. */
  goOffline(vehicles) {
    let changed = false;
    for (const vehicle of vehicles) {
      changed ||= vehicle.liveAt !== undefined;
      vehicle.liveAt = undefined;
      vehicle.lat = undefined;
      vehicle.lon = undefined;
    }
    if (changed) {
      this.updateStatus().catch(() => {});
      this.publishAllTransports().catch(() => {});
    }
  }

  /** Latitude and longitude come apart: paired TIMINGS.positionSettle after the first one. */
  onCoordinate(vehicle, metric, text, live) {
    const [name, limit] = metric === LATITUDE ? ['lat', 90] : ['lon', 180];
    vehicle[name] = { value: coordinate(text, limit), live };
    // Armed once, never pushed back: a moving vehicle sends without a pause.
    const timer = `position:${vehicle.id}`;
    if (this.timersById[timer] === undefined) {
      this.later(timer, TIMINGS.positionSettle, () => {
        const { lat, lon } = vehicle;
        this.record(
          vehicle,
          'position',
          roundedPosition(lat?.value, lon?.value),
          Boolean(lat?.live && lon?.live),
        );
      });
    }
  }

  /** A value read: `undefined` is unknown (the last value stays); only a live one is sent. */
  record(vehicle, key, value, live) {
    if (value === undefined) {
      return;
    }
    if (!vehicle.features.has(key)) {
      vehicle.features.add(key);
      this.scheduleRebuild();
    }
    if (!live) {
      return;
    }
    const id = this.featureId(vehicle, key);
    const { kind } = FEATURES[key];
    if (kind === 'counter') {
      const known = this.knownOf(id)?.value.state ?? -Infinity;
      const latest = this.latest.get(id)?.value.state ?? -Infinity;
      if (value.state < Math.max(known, latest)) {
        this.warnOnce(`counter:${id}`, `A lower ${key} was ignored (it never goes down)`);
        return;
      }
    }
    const at = this.now();
    this.latest.set(id, { value, at });
    if (this.created.has(id)) {
      this.publisher.push(id, value, { throttle: kind === 'measurement' || kind === 'text' });
      this.known.set(id, { value, at });
    }
  }

  /** What Gladys has of a feature: the last value sent, else the one of its device. */
  knownOf(id) {
    const sent = this.known.get(id);
    if (sent) {
      return sent;
    }
    const feature = this.gladysFeatures?.get(id);
    if (!feature) {
      return undefined;
    }
    const changed = Date.parse(feature.last_value_changed ?? '');
    const at = Number.isFinite(changed) ? changed : undefined;
    if (feature.category === 'text') {
      return typeof feature.last_value_string === 'string'
        ? { value: { text: feature.last_value_string }, at }
        : undefined;
    }
    return typeof feature.last_value === 'number' && Number.isFinite(feature.last_value)
      ? { value: { state: feature.last_value }, at }
      : undefined;
  }

  // --- Devices -----------------------------------------------------------------------

  /** The devices of Gladys, read again (their features and last values). */
  async refreshDevices() {
    await this.gladys.getDevices?.().catch(() => undefined);
    this.refreshCreated();
  }

  refreshCreated() {
    this.gladysFeatures = new Map();
    for (const device of this.gladys.devices ?? []) {
      for (const feature of device.features ?? []) {
        if (typeof feature.external_id === 'string') {
          this.gladysFeatures.set(feature.external_id, feature);
        }
      }
    }
    this.created = new Set(this.gladysFeatures.keys());
  }

  scheduleRebuild() {
    this.later('rebuild', TIMINGS.discoveryDebounce, () => this.rebuild());
  }

  /** The vehicles as Gladys devices (Discovery), then the status and the badges. */
  async rebuild({ force = false } = {}) {
    const devices = [...this.vehicles.values()]
      .filter((vehicle) => vehicle.features.size > 0)
      .map((vehicle) => buildDevice(this.gladys, vehicle, this.config.language));
    const list = this.keepCreatedFeatures(devices);
    const json = JSON.stringify(list);
    if (force || json !== this.publishedDevices) {
      this.publishedDevices = json;
      await this.gladys
        .publishDiscoveredDevices(list)
        .catch((err) => this.logger.warn(`Publishing the devices failed: ${err.message}`));
    }
    await this.updateStatus();
    await this.publishAllTransports();
  }

  /**
   * A device the user created never loses a feature (the core would show
   * "Update" and drop its history): the features of the created device that
   * the new build lacks are kept as they are.
   */
  keepCreatedFeatures(devices) {
    const created = new Map((this.gladys.devices ?? []).map((d) => [d.external_id, d]));
    return devices.map((device) => {
      const old = created.get(device.external_id);
      if (!old) {
        return device;
      }
      const ids = new Set(device.features.map((f) => f.external_id));
      const kept = (old.features ?? [])
        .filter((f) => typeof f.external_id === 'string' && !ids.has(f.external_id))
        .map((f) => {
          const copy = {};
          for (const key of [
            'name',
            'external_id',
            'category',
            'type',
            'unit',
            'min',
            'max',
            'read_only',
            'has_feedback',
            'keep_history',
          ]) {
            if (f[key] !== undefined && f[key] !== null) {
              copy[key] = f[key];
            }
          }
          return copy;
        });
      return kept.length === 0 ? device : { ...device, features: [...device.features, ...kept] };
    });
  }

  /** The user created (or updated) a device: the live values received so far are sent, dated. */
  async deviceCreated(device) {
    this.refreshCreated();
    if (typeof device?.external_id === 'string' && this.isOurs(device)) {
      // A feature removed from the device (an update): its counter starts over.
      this.forgetCounters(
        device.external_id,
        new Set((device.features ?? []).map((f) => f?.external_id)),
      );
    }
    this.transports.delete(device?.external_id);
    for (const feature of device?.features ?? []) {
      const id = feature?.external_id;
      const latest = typeof id === 'string' ? this.latest.get(id) : undefined;
      if (latest) {
        // Dated: received before, it starts no scene.
        const at = Math.min(latest.at, this.now());
        this.publisher.push(id, { ...latest.value, created_at: new Date(at).toISOString() });
        this.known.set(id, latest);
      }
    }
    await this.publishAllTransports().catch(() => {});
  }

  async deviceDeleted(device) {
    this.refreshCreated();
    if (typeof device?.external_id === 'string') {
      this.transports.delete(device.external_id);
      this.publisher.forget(device.external_id);
      for (const id of this.known.keys()) {
        if (id.startsWith(`${device.external_id}:`)) {
          this.known.delete(id);
        }
      }
      this.forgetCounters(device.external_id);
    }
  }

  /**
   * The counters (odometer, grid energy) of a device read so far are forgotten, except
   * the features in `kept`: deleting the feature (or the device) is the way
   * out of an absurd value that blocks every lower one after it.
   */
  forgetCounters(deviceId, kept = new Set()) {
    for (const id of [...this.latest.keys()]) {
      const key = id.split(':').at(-1);
      if (id.startsWith(`${deviceId}:`) && FEATURES[key]?.kind === 'counter' && !kept.has(id)) {
        this.latest.delete(id);
        this.known.delete(id);
      }
    }
  }

  /** Gladys asks for the devices: the list now. */
  async scan() {
    await this.rebuild({ force: true });
  }

  // --- Transport badge -------------------------------------------------------------------

  async publishAllTransports() {
    const online = new Set(
      [...this.vehicles.values()]
        .filter((v) => v.liveAt !== undefined && this.client?.connected)
        .map((v) => this.gladys.externalIds(DEVICE_TYPE, v.id).device),
    );
    const entries = [];
    for (const device of this.gladys.devices ?? []) {
      const id = device.external_id;
      if (!this.isOurs(device)) {
        continue;
      }
      const transport = online.has(id) ? DEVICE_TRANSPORTS.LOCAL : DEVICE_TRANSPORTS.UNREACHABLE;
      if (this.transports.get(id) !== transport) {
        this.transports.set(id, transport);
        entries.push({ external_id: id, transport });
      }
    }
    for (let i = 0; i < entries.length; i += 100) {
      await this.gladys
        .publishTransports(entries.slice(i, i + 100))
        .catch((err) => this.logger.warn(`Transport badges failed: ${err.message}`));
    }
  }

  // --- The "Test the connection" button ---------------------------------------------------

  async testConnection() {
    // The cooldown first: a burst of clicks never reaches the broker either.
    const mono = this.monotonic();
    if (this.lastTest !== undefined && mono - this.lastTest < TIMINGS.testCooldown) {
      return TEST.tooSoon;
    }
    this.lastTest = mono;
    // The saved configuration as it is now (never an older copy).
    const raw = await this.gladys.getConfig().catch(() => this.rawConfig ?? {});
    const config = normalizeConfig(raw);
    if (config.problem) {
      return T.problem(config.problem);
    }
    const answer = await this.probe(config);
    if (answer.reached && (this.refusedKey !== undefined || this.memory?.pause.failures > 0)) {
      // The credentials work again: the integration reconnects.
      await this.forgetFailures();
      await this.start(raw);
    } else if (
      answer.refused &&
      this.memory &&
      !this.client?.connected &&
      credentialsKey(config) === this.credKey
    ) {
      // A clear refusal: the main connection does not send them once more.
      await this.onRefused(answer.refused);
    }
    return answer.text;
  }

  /** A second, short connection: { text, reached, refused }. */
  probe(config) {
    const { promise, resolve } = Promise.withResolvers();
    let probe;
    let timer;
    let done = false;
    let protocolVersion = this.protocolVersion;
    /** base topic -> its module is said to be connected */
    const seen = new Map();
    const drop = () => {
      probe?.removeAllListeners?.();
      probe?.on?.('error', () => {});
      probe?.end(true);
    };
    const finish = (result) => {
      if (!done) {
        done = true;
        this.timers.clearTimeout(timer);
        drop();
        resolve(result);
      }
    };
    const listened = () => {
      const online = [...seen.values()].filter(Boolean).length;
      finish({
        text: seen.size > 0 ? TEST.ok(seen.size, online) : TEST.none(config.prefix !== undefined),
        reached: true,
      });
    };
    const open = () => {
      try {
        probe = this.connect(config, { protocolVersion });
      } catch (err) {
        finish({ text: TEST.failed(errorReason(err)) });
        return;
      }
      probe.on('error', (err) => {
        if (isProtocolRefusal(err) && protocolVersion === 5) {
          protocolVersion = 4;
          drop();
          open();
          return;
        }
        const reason = errorReason(err);
        finish(
          isRefusal(err)
            ? { text: TEST.refused(reason), refused: reason }
            : { text: TEST.failed(reason) },
        );
      });
      // Closed without a word: answered now, the credentials are not sent a second time.
      probe.on('close', () => finish({ text: TEST.failed('the broker closed the connection') }));
      probe.on('message', (topic, payload) => {
        const info = parseTopic(topic, config);
        const text = payloadText(payload);
        if (!info || !text || (!seen.has(info.base) && seen.size >= LIMITS.vehicles)) {
          return;
        }
        const connected = info.metric === CONNECTED ? text === 'yes' : seen.get(info.base);
        seen.set(info.base, connected ?? false);
      });
      probe.on('connect', () => {
        this.timers.clearTimeout(timer);
        timer = this.timers.setTimeout(listened, TIMINGS.testListen);
        probe.subscribe(
          [CONNECTED, 'v.b.soc'].map((metric) => topicOf(config, metric)),
          { qos: 0 },
        );
      });
    };
    timer = this.timers.setTimeout(
      () => finish({ text: TEST.failed('timeout') }),
      TIMINGS.connectTimeout + 1000,
    );
    open();
    return promise;
  }
}
