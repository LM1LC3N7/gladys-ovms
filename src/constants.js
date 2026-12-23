// -----------------------------------------------------------------------------
// Keys shared with the manifest (frozen: users store them in their scenes and
// configuration) and the tuning of the integration.
// -----------------------------------------------------------------------------

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

/** Manifest `actions` keys. */
export const ACTIONS = {
  TEST: 'test_connection',
};

/** The `type` part of the external ids: ext:<selector>:vehicle:<id> (forever). */
export const DEVICE_TYPE = 'vehicle';

export const LIMITS = {
  /** Gladys accepts 300 states per minute: a margin for the other paths. */
  statesPerMinute: 250,
  /** The largest MQTT packet accepted from the broker (OVMS values are a few bytes). */
  packetBytes: 64 * 1024,
  /** A payload read as a value: the longest read here (four tyres) is under 100 bytes. */
  payloadBytes: 1024,
  /** Vehicles followed at once. */
  vehicles: 20,
  /** The topic prefix typed in the configuration. */
  prefix: 200,
};

/** Decimal places of the published position: 3 = about 110 m north-south, less east-west. */
export const POSITION_DECIMALS = 3;

export const TIMINGS = {
  /** Broker connection timeout. */
  connectTimeout: 10 * SECOND,
  /** Delay between two reconnection attempts to an unreachable broker. */
  reconnectPeriod: 10 * SECOND,
  /** ...and this often after a few failed attempts in a row. */
  reconnectSlow: MINUTE,
  /** The pending states are sent at this pace. */
  flushInterval: SECOND,
  /** A measurement (battery, power, temperatures...) is sent at most this often per feature. */
  measurementInterval: 10 * SECOND,
  /** An unchanged value published again by the module is re-sent after this long. */
  stateHeartbeat: 30 * MINUTE,
  /** Latitude and longitude come in two messages: paired this long after the first. */
  positionSettle: 2 * SECOND,
  /** A new vehicle or feature is published to Discovery after this pause. */
  discoveryDebounce: 2 * SECOND,
  /** No OVMS message this long after the subscription: the status says so. */
  noDataAfter: 30 * SECOND,
  /**
   * The module sends all its metrics again every 20 min by default
   * (updatetime.sendall, 1200 s): silent for three times that, a vehicle is
   * no longer said to be online.
   */
  liveFor: HOUR,
  /** The silent vehicles are looked for (and a failed save tried again) this often. */
  tick: MINUTE,
  /** /data may take this long to answer; past it, tried again after `storeRetry`. */
  storeTimeout: 5 * SECOND,
  storeRetry: 10 * SECOND,
  /** How long the connection test listens. */
  testListen: 10 * SECOND,
  /** Two connection tests at least this far apart. */
  testCooldown: 10 * SECOND,
  /**
   * A broker closing (or leaving unanswered) the connection twice in a row
   * once it received the credentials, without refusing them: the next tries
   * (the last one repeats). A clear refusal has no next try at all.
   */
  unansweredRetry: [15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR],
  /** The configuration could not be read from Gladys: next tries (the last one repeats). */
  configRetry: [5 * SECOND, 15 * SECOND, MINUTE, 5 * MINUTE],
};
