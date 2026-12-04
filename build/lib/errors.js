"use strict";
// Typed error codes of the gateway. Replies keep the `error` text and add `code`
// plus optional details (hciStatus, attError, rssi, rssiAgeMs).
Object.defineProperty(exports, "__esModule", { value: true });
exports.GatewayError = exports.GATEWAY_STOPPING = exports.RADIO_RESTARTING = exports.RADIO_RESTART_ABORTED = void 0;
exports.toGatewayError = toGatewayError;
exports.toErrorPayload = toErrorPayload;
exports.fromErrorPayload = fromErrorPayload;
const CODES = [
    'INVALID_ARGUMENT',
    'DEVICE_NOT_SEEN',
    'NOT_FOUND',
    'BUSY',
    'LINK_FAILED',
    'TIMEOUT',
    'ATT_ERROR',
    'RADIO_RESTART',
    'RADIO_UNAVAILABLE',
    'INTERNAL',
];
// These texts must never match the Hoymiles retry expression
// /Unknown Connection Identifier|Disconnected \d+|Connection Failed to be Established/i.
exports.RADIO_RESTART_ABORTED = 'Bluetooth radio process restarted, request aborted';
exports.RADIO_RESTARTING = 'Bluetooth radio process is restarting';
exports.GATEWAY_STOPPING = 'Bluetooth gateway is stopping';
const DETAIL_KEYS = ['hciStatus', 'attError', 'rssi', 'rssiAgeMs'];
class GatewayError extends Error {
    code;
    details;
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'GatewayError';
        this.code = code;
        this.details = details;
    }
}
exports.GatewayError = GatewayError;
function toGatewayError(e) {
    if (e instanceof GatewayError) {
        return e;
    }
    const message = e instanceof Error ? e.message : String(e);
    const hci = /\(0x([0-9a-f]{1,2})\)$/i.exec(message);
    if (hci) {
        return new GatewayError('LINK_FAILED', message, { hciStatus: parseInt(hci[1], 16) });
    }
    const disc = /^Disconnected (\d+)$/.exec(message);
    if (disc) {
        return new GatewayError('LINK_FAILED', message, { hciStatus: parseInt(disc[1], 10) });
    }
    // noble's texts for a controller that was lost: a connect or an operation cut short by its cleanup, and
    // a connect refused while the adapter is not powered on.
    if (/^(?:Disconnected )?cleanup$/.test(message) || /^Cannot connect while adapter state is /.test(message)) {
        return new GatewayError('RADIO_UNAVAILABLE', message);
    }
    return new GatewayError('INTERNAL', message);
}
function toErrorPayload(e) {
    const err = toGatewayError(e);
    const payload = { error: err.message, code: err.code };
    for (const key of DETAIL_KEYS) {
        const value = err.details[key];
        if (value !== undefined) {
            payload[key] = value;
        }
    }
    return payload;
}
function fromErrorPayload(p) {
    const code = CODES.includes(p.code) ? p.code : 'INTERNAL';
    const details = {};
    for (const key of DETAIL_KEYS) {
        if (p[key] !== undefined) {
            details[key] = p[key];
        }
    }
    return new GatewayError(code, p.error, details);
}
//# sourceMappingURL=errors.js.map