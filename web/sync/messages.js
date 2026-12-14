// @ts-check
// What the device signs. These texts are the wire format the sync function checks (supabase/functions/sync/handler.ts): fixed text, one field per
// line, the payload last. The version word in front means a signature made for one purpose can never be replayed as another (domain separation).

/** @param {string} deviceId @param {number} signedAt epoch seconds @returns {string} */
export const leaseMessage = (deviceId, signedAt) => `hestrum-lease-v1\n${deviceId}\n${signedAt}`;

/** @param {{ deviceId: string, idempotencyKey: string, nonce: string, kind: string, clientTime: string, payloadJson: string }} a @returns {string} */
export const intentMessage = (a) => ['hestrum-intent-v1', a.deviceId, a.idempotencyKey, a.nonce, a.kind, a.clientTime, a.payloadJson].join('\n');

/** @param {string} deviceId @param {number} signedAt epoch seconds @returns {string} */
export const catalogueMessage = (deviceId, signedAt) => `hestrum-catalogue-v1\n${deviceId}\n${signedAt}`;

/** The cursor is signed too, so a request cannot be re-pointed at another position. An empty line means "from the start". @param {string} deviceId @param {number} signedAt epoch seconds @param {string | null} cursor @returns {string} */
export const pullMessage = (deviceId, signedAt, cursor) => `hestrum-pull-v1\n${deviceId}\n${signedAt}\n${cursor ?? ''}`;
