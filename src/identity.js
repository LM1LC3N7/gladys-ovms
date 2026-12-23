// -----------------------------------------------------------------------------
// Ids and marks derived from the salt of /data, never reversible to a topic
// or to credentials by reading Gladys, a log or a status.
//
// The topics of OVMS hold the user name of the module and the vehicle id,
// which many owners set to their number plate: the id of a device is a salted
// digest of them (a plain digest of a number plate is found again in minutes).
// -----------------------------------------------------------------------------

import { createHmac } from 'node:crypto';

const digest = (salt, label, text) =>
  createHmac('sha256', Buffer.from(salt, 'hex')).update(`${label}\n${text}`).digest();

/** The platform id of the vehicle publishing under `base` ("ovms/<user>/<vehicle id>/"). */
export const vehicleId = (salt, base) => digest(salt, 'vehicle', base).toString('hex').slice(0, 12);

/**
 * The mark of refused credentials: two bytes of independent digests. Too
 * short to find the password again (a dictionary leaves one word in 65536),
 * enough to recognize the same ones after a restart.
 */
export const refusedMark = (salt, credentials) => [
  digest(salt, 'refused-1', credentials)[0],
  digest(salt, 'refused-2', credentials)[0],
];

export const sameMark = (a, b) => Boolean(a && b) && a[0] === b[0] && a[1] === b[1];
