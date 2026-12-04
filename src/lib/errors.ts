// Typed error codes of the gateway. Replies keep the `error` text and add `code`
// plus optional details (hciStatus, attError, rssi, rssiAgeMs).

export type GatewayErrorCode =
    | 'INVALID_ARGUMENT'
    | 'DEVICE_NOT_SEEN'
    | 'NOT_FOUND'
    | 'BUSY'
    | 'LINK_FAILED'
    | 'TIMEOUT'
    | 'ATT_ERROR'
    | 'RADIO_RESTART'
    | 'RADIO_UNAVAILABLE'
    | 'INTERNAL';

const CODES: readonly GatewayErrorCode[] = [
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

export interface ErrorDetails {
    hciStatus?: number;
    attError?: number;
    rssi?: number;
    rssiAgeMs?: number;
}

export interface ErrorPayload extends ErrorDetails {
    error: string;
    code: GatewayErrorCode;
}

// These texts must never match the Hoymiles retry expression
// /Unknown Connection Identifier|Disconnected \d+|Connection Failed to be Established/i.
export const RADIO_RESTART_ABORTED = 'Bluetooth radio process restarted, request aborted';
export const RADIO_RESTARTING = 'Bluetooth radio process is restarting';
export const GATEWAY_STOPPING = 'Bluetooth gateway is stopping';

const DETAIL_KEYS: (keyof ErrorDetails)[] = ['hciStatus', 'attError', 'rssi', 'rssiAgeMs'];

export class GatewayError extends Error {
    readonly code: GatewayErrorCode;
    readonly details: ErrorDetails;

    constructor(code: GatewayErrorCode, message: string, details: ErrorDetails = {}) {
        super(message);
        this.name = 'GatewayError';
        this.code = code;
        this.details = details;
    }
}

export function toGatewayError(e: unknown): GatewayError {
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

export function toErrorPayload(e: unknown): ErrorPayload {
    const err = toGatewayError(e);
    const payload: ErrorPayload = { error: err.message, code: err.code };
    for (const key of DETAIL_KEYS) {
        const value = err.details[key];
        if (value !== undefined) {
            payload[key] = value;
        }
    }
    return payload;
}

export function fromErrorPayload(p: ErrorPayload): GatewayError {
    const code = CODES.includes(p.code) ? p.code : 'INTERNAL';
    const details: ErrorDetails = {};
    for (const key of DETAIL_KEYS) {
        if (p[key] !== undefined) {
            details[key] = p[key];
        }
    }
    return new GatewayError(code, p.error, details);
}
