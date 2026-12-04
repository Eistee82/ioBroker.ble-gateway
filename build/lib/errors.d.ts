export type GatewayErrorCode = 'INVALID_ARGUMENT' | 'DEVICE_NOT_SEEN' | 'NOT_FOUND' | 'BUSY' | 'LINK_FAILED' | 'TIMEOUT' | 'ATT_ERROR' | 'RADIO_RESTART' | 'RADIO_UNAVAILABLE' | 'INTERNAL';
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
export declare const RADIO_RESTART_ABORTED = "Bluetooth radio process restarted, request aborted";
export declare const RADIO_RESTARTING = "Bluetooth radio process is restarting";
export declare const GATEWAY_STOPPING = "Bluetooth gateway is stopping";
export declare class GatewayError extends Error {
    readonly code: GatewayErrorCode;
    readonly details: ErrorDetails;
    constructor(code: GatewayErrorCode, message: string, details?: ErrorDetails);
}
export declare function toGatewayError(e: unknown): GatewayError;
export declare function toErrorPayload(e: unknown): ErrorPayload;
export declare function fromErrorPayload(p: ErrorPayload): GatewayError;
