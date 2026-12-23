// -----------------------------------------------------------------------------
// Runtime texts (English and French): feature names, the status of the
// integration and the answers of the button. None of them ever carries the
// password of the broker, the topic prefix, the user name or the vehicle id of a
// module (often a number plate), nor a position.
// -----------------------------------------------------------------------------

import { LIMITS } from './constants.js';

const PACKET_KB = Math.round(LIMITS.packetBytes / 1024);

const both = (en, fr) => ({ en, fr });

/** "45 s", "5 min", "2 h". */
export function age(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) {
    return `${seconds} s`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/** The name of a device, followed by the start of its id. */
export const DEVICE_NAME = { en: 'OVMS vehicle', fr: 'Véhicule OVMS' };

/** Feature names, by language (the keys of src/car.js FEATURES). */
export const FEATURE_NAMES = {
  en: {
    battery_level: 'Battery level',
    battery_health: 'Battery health',
    range_estimated: 'Estimated range',
    range_ideal: 'Ideal range',
    battery_temperature: 'Battery temperature',
    battery_voltage: 'Battery voltage',
    battery_power: 'Battery power (output positive)',
    auxiliary_voltage: '12 V battery voltage',
    charging_state: 'Charging state',
    charging: 'Charging',
    plugged_in: 'Plugged in',
    charge_power: 'Charging power',
    charge_current: 'Charging current',
    charge_voltage: 'Charging voltage',
    charge_energy: 'Energy of the charge',
    grid_energy_total: 'Energy drawn from the grid (total)',
    charge_limit: 'Charge limit',
    charge_time_remaining: 'Time to full charge',
    cabin_temperature: 'Cabin temperature',
    outside_temperature: 'Outside temperature',
    climate_on: 'Climate on',
    odometer: 'Odometer',
    locked: 'Locked',
    door_front_left: 'Front left door open',
    door_front_right: 'Front right door open',
    door_rear_left: 'Rear left door open',
    door_rear_right: 'Rear right door open',
    hood: 'Bonnet open',
    trunk: 'Boot open',
    charge_port: 'Charge port open',
    tyre_front_left: 'Tyre pressure front left',
    tyre_front_right: 'Tyre pressure front right',
    tyre_rear_left: 'Tyre pressure rear left',
    tyre_rear_right: 'Tyre pressure rear right',
    position: 'Position (rounded)',
  },
  fr: {
    battery_level: 'Niveau de batterie',
    battery_health: 'Santé de la batterie',
    range_estimated: 'Autonomie estimée',
    range_ideal: 'Autonomie idéale',
    battery_temperature: 'Température de la batterie',
    battery_voltage: 'Tension de la batterie',
    battery_power: 'Puissance de la batterie (sortie positive)',
    auxiliary_voltage: 'Tension de la batterie 12 V',
    charging_state: 'État de charge',
    charging: 'En charge',
    plugged_in: 'Branché',
    charge_power: 'Puissance de charge',
    charge_current: 'Courant de charge',
    charge_voltage: 'Tension de charge',
    charge_energy: 'Énergie de la charge',
    grid_energy_total: 'Énergie prise au réseau (total)',
    charge_limit: 'Limite de charge',
    charge_time_remaining: 'Temps avant charge complète',
    cabin_temperature: 'Température intérieure',
    outside_temperature: 'Température extérieure',
    climate_on: 'Climatisation en marche',
    odometer: 'Compteur kilométrique',
    locked: 'Verrouillé',
    door_front_left: 'Porte avant gauche ouverte',
    door_front_right: 'Porte avant droite ouverte',
    door_rear_left: 'Porte arrière gauche ouverte',
    door_rear_right: 'Porte arrière droite ouverte',
    hood: 'Capot ouvert',
    trunk: 'Coffre ouvert',
    charge_port: 'Trappe de charge ouverte',
    tyre_front_left: 'Pression pneu avant gauche',
    tyre_front_right: 'Pression pneu avant droit',
    tyre_rear_left: 'Pression pneu arrière gauche',
    tyre_rear_right: 'Pression pneu arrière droit',
    position: 'Position (arrondie)',
  },
};

const PROBLEMS = {
  empty: both(
    'Type the address of the MQTT broker your OVMS module publishes to.',
    "Saisissez l'adresse du broker MQTT où publie votre module OVMS.",
  ),
  invalid: both(
    'The broker address is not valid: an IP address or a name, or mqtt://address:port, mqtts://address:port.',
    "L'adresse du broker n'est pas valide : une adresse IP ou un nom, ou mqtt://adresse:port, mqtts://adresse:port.",
  ),
  credentials: both(
    'Type the user name and the password in their own fields, not in the broker address.',
    "Saisissez l'utilisateur et le mot de passe dans leurs champs, pas dans l'adresse du broker.",
  ),
  prefix: both(
    'The topic prefix is not valid: exactly the one set in the OVMS module, without + nor #, 200 characters at most. Leave it empty if the module has none.',
    "Le préfixe des sujets n'est pas valide : exactement celui réglé dans le module OVMS, sans + ni #, 200 caractères au plus. Laissez vide si le module n'en a pas.",
  ),
  control: both(
    'The user name or the password holds a line break or a control character.',
    "L'utilisateur ou le mot de passe contient un retour à la ligne ou un caractère de contrôle.",
  ),
  password_without_user: both(
    'A password without a user name: type the user name of the broker too.',
    "Un mot de passe sans utilisateur : saisissez aussi l'utilisateur du broker.",
  ),
};

/** Where the vehicles are looked for, without showing the prefix typed. */
const where = (custom) =>
  custom
    ? both('under the configured topic prefix', 'sous le préfixe de sujets configuré')
    : both('on ovms/<user>/<vehicle id>/metric/...', 'sur ovms/<user>/<vehicle id>/metric/...');

/** Status texts (multi-language objects for setConnectionStatus). */
export const T = {
  problem: (key) => PROBLEMS[key] ?? PROBLEMS.invalid,
  configUnread: (wait) =>
    both(
      `The configuration could not be read from Gladys: next try in ${wait}.`,
      `La configuration n'a pas pu être lue dans Gladys : nouvel essai dans ${wait}.`,
    ),
  connecting: both('Connecting to the MQTT broker...', 'Connexion au broker MQTT...'),
  unreachable: (reason, wait = '10 s') =>
    both(
      `MQTT broker unreachable (${reason}): next try in ${wait}.`,
      `Broker MQTT injoignable (${reason}) : nouvel essai dans ${wait}.`,
    ),
  dataUnreadable: (wait) =>
    both(
      `The state of the integration in /data could not be read or saved: next try in ${wait}.`,
      `L'état de l'intégration dans /data n'a pas pu être lu ou enregistré : nouvel essai dans ${wait}.`,
    ),
  lost: both(
    'Connection to the MQTT broker lost: reconnecting.',
    'Connexion au broker MQTT perdue : reconnexion.',
  ),
  refused: (reason) =>
    both(
      `The MQTT broker refused the connection (${reason}): stopped, no new try. Correct the user name and the password, or press "Test the connection".`,
      `Le broker MQTT a refusé la connexion (${reason}) : arrêté, aucun nouvel essai. Corrigez l'utilisateur et le mot de passe, ou appuyez sur « Tester la connexion ».`,
    ),
  stopped: both(
    'Stopped: the MQTT broker refused these credentials. Correct the user name and the password, or press "Test the connection".',
    "Arrêté : le broker MQTT a refusé ces identifiants. Corrigez l'utilisateur et le mot de passe, ou appuyez sur « Tester la connexion ».",
  ),
  unanswered: (wait) =>
    both(
      `The MQTT broker closed the connection twice without answering: next try in ${wait}, or press "Test the connection".`,
      `Le broker MQTT a fermé la connexion deux fois sans répondre : nouvel essai dans ${wait}, ou appuyez sur « Tester la connexion ».`,
    ),
  waiting: (custom) =>
    both(
      `Connected to the broker, waiting for OVMS (${where(custom).en}).`,
      `Connecté au broker, en attente d'OVMS (${where(custom).fr}).`,
    ),
  noData: (custom) =>
    both(
      `Connected to the broker, but nothing from OVMS ${where(custom).en}. Check the server V3 settings of the module and its topic prefix (see the guide).`,
      `Connecté au broker, mais rien d'OVMS ${where(custom).fr}. Vérifiez les réglages « server V3 » du module et son préfixe de sujets (voir le guide).`,
    ),
  /** Vehicles known, none sending: the broker only gave values of an unknown age. */
  silent: (total, notes = {}) =>
    withNotes(
      `Connected to the broker. ${total} vehicle(s) known, none sending now: module offline, or its next sending is awaited (every 20 min by default).`,
      `Connecté au broker. ${total} véhicule(s) connu(s), aucun n'envoie en ce moment : module hors ligne, ou son prochain envoi est attendu (toutes les 20 min par défaut).`,
      notes,
    ),
  connected: (online, total, notes = {}) =>
    withNotes(
      `Connected: ${online} vehicle(s) online out of ${total}.`,
      `Connecté : ${online} véhicule(s) en ligne sur ${total}.`,
      notes,
    ),
};

function withNotes(en, fr, { protocol3 = false, capped = 0 } = {}) {
  if (capped > 0) {
    en += ` ${capped} other vehicle(s) ignored (${LIMITS.vehicles} at most).`;
    fr += ` ${capped} autre(s) véhicule(s) ignoré(s) (${LIMITS.vehicles} au plus).`;
  }
  if (protocol3) {
    en += ` The broker speaks MQTT 3.1.1 only: messages over ${PACKET_KB} KB cut the connection.`;
    fr += ` Le broker ne parle que MQTT 3.1.1 : un message de plus de ${PACKET_KB} Ko coupe la connexion.`;
  }
  return both(en, fr);
}

/** Answers of the "Test the connection" button. */
export const TEST = {
  tooSoon: both(
    'Wait a few seconds between two tests.',
    'Attendez quelques secondes entre deux tests.',
  ),
  failed: (reason) =>
    both(`MQTT broker unreachable: ${reason}.`, `Broker MQTT injoignable : ${reason}.`),
  refused: (reason) =>
    both(
      `The broker refused the connection: ${reason}. Check the user name and the password.`,
      `Le broker a refusé la connexion : ${reason}. Vérifiez l'utilisateur et le mot de passe.`,
    ),
  ok: (total, online) =>
    both(
      `Connected to the broker. ${total} OVMS vehicle(s) found, ${online} with its module said to be connected.`,
      `Connecté au broker. ${total} véhicule(s) OVMS trouvé(s), dont ${online} au module annoncé connecté.`,
    ),
  none: (custom) =>
    both(
      `Connected to the broker, but no OVMS vehicle ${where(custom).en} within 10 s. Check the server V3 settings of the module and its topic prefix.`,
      `Connecté au broker, mais aucun véhicule OVMS ${where(custom).fr} en 10 s. Vérifiez les réglages « server V3 » du module et son préfixe de sujets.`,
    ),
};
