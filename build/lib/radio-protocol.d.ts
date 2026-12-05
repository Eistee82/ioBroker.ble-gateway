import type { BleFilter, GattConnectionInfo } from '../types';
import type { WireAdvertisement } from './advertisement';
import type { ErrorPayload } from './errors';
export type RadioMethod = 'gattConnect' | 'gattSubscribe' | 'gattUnsubscribe' | 'gattWrite' | 'gattRead' | 'gattDescriptors' | 'gattReadDescriptor' | 'gattWriteDescriptor' | 'gattDisconnect' | 'dropOwner' | 'setFilters' | 'diagScan';
export type ParentMessage = {
    t: 'init';
    hciId: number;
    debug: boolean;
    title: string;
} | {
    t: 'req';
    id: number;
    method: RadioMethod;
    owner: string;
    payload: unknown;
} | {
    t: 'shutdown';
};
export type WorkerMessage = {
    t: 'state';
    powerState: string;
    scanning: boolean;
} | {
    t: 'ads';
    ads: WireAdvertisement[];
} | {
    t: 'push';
    to: string;
    command: 'gattNotify' | 'gattDisconnected';
    message: unknown;
} | {
    t: 'conns';
    list: GattConnectionInfo[];
} | {
    t: 'link';
    address: string | null;
} | {
    t: 'res';
    id: number;
    result?: unknown;
    error?: ErrorPayload;
} | {
    t: 'hb';
    lagMs: number;
} | {
    t: 'log';
    level: 'debug' | 'info' | 'warn' | 'error';
    msg: string;
} | {
    t: 'fail';
    reason: string;
};
/** Payload of `setFilters`: the union of all subscription filters (empty = no scan needed). */
export interface SetFiltersPayload {
    filters: BleFilter[];
}
/** Result of `setFilters`. */
export interface SetFiltersResult {
    scanning: boolean;
}
/** The owner of the gateway's own requests to the radio process; no message sender may ever be this owner. */
export declare const INTERNAL_OWNER = "adapter";
/** The longest diagnostic scan; a longer request is shortened to this. */
export declare const MAX_DIAG_MS = 600000;
/** Payload of `diagScan`. */
export interface DiagScanPayload {
    ms: number;
}
/** One device of a `diagScan` result. */
export interface DiagScanDevice {
    address: string;
    localName: string;
    rssi: number;
}
/** Result of `dropOwner`. */
export interface DropOwnerResult {
    closed: number;
}
/** Heartbeat every second; the adapter kills a radio process that is silent for HEARTBEAT_TIMEOUT_MS. */
export declare const HEARTBEAT_INTERVAL_MS = 1000;
export declare const HEARTBEAT_TIMEOUT_MS = 10000;
/** Advertisements are sent in bundles at this interval. */
export declare const AD_BATCH_MS = 100;
/** Waits before the 1st, 2nd, ... restart of the radio process in a row (the last one repeats). */
export declare const RESTART_BACKOFF_MS: number[];
/** A radio process that ran this long counts as stable: the restart series begins again. */
export declare const STABLE_RUN_MS = 300000;
/** How long a request waits for the radio process to become ready. */
export declare const READY_WAIT_MS = 15000;
/** A controller that stays away this long after it was ready restarts the radio process. */
export declare const POWER_LOSS_RESTART_MS = 15000;
/** On unload the adapter kills a radio process that has not exited after this long. */
export declare const UNLOAD_KILL_MS = 3000;
/** V8 heap limit of the radio process. */
export declare const WORKER_MAX_OLD_SPACE_MB = 128;
/** A device seen this recently is taken from the cache instead of scanning for it; the cache is pruned at this interval. */
export declare const PERIPHERAL_FRESH_MS = 30000;
/** A device that noble has not seen for this long (and that is not in use) is dropped from noble's internal tables. */
export declare const NOBLE_FORGET_MS = 600000;
/** A scan without any advertisement for this long is restarted. */
export declare const SCAN_SILENCE_MS = 60000;
