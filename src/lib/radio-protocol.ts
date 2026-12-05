// Protocol between the adapter process and the radio process (the child that
// owns noble). Messages are plain JSON objects sent over Node's IPC channel;
// every one carries a type tag `t`.
//
// Adapter -> radio:  init, req (one answer each, matched by id), shutdown
// Radio -> adapter:  res (answer to a req), state, ads, push, conns, link, hb, log, fail

import type { BleFilter, GattConnectionInfo } from '../types';
import type { WireAdvertisement } from './advertisement';
import type { ErrorPayload } from './errors';

export type RadioMethod =
    | 'gattConnect'
    | 'gattSubscribe'
    | 'gattUnsubscribe'
    | 'gattWrite'
    | 'gattRead'
    | 'gattDescriptors'
    | 'gattReadDescriptor'
    | 'gattWriteDescriptor'
    | 'gattDisconnect'
    | 'dropOwner'
    | 'setFilters'
    | 'diagScan';

export type ParentMessage =
    // First message: which controller to open and how chatty to be. `title` becomes the process title.
    | { t: 'init'; hciId: number; debug: boolean; title: string }
    // A request; `owner` is the instance the GATT connections belong to.
    | { t: 'req'; id: number; method: RadioMethod; owner: string; payload: unknown }
    | { t: 'shutdown' };

export type WorkerMessage =
    // Controller power state and whether the scan runs; sent on every change.
    | { t: 'state'; powerState: string; scanning: boolean }
    // Advertisements that match the union of all filters, bundled every AD_BATCH_MS.
    | { t: 'ads'; ads: WireAdvertisement[] }
    // A message for a GATT client (`to` = instance id).
    | { t: 'push'; to: string; command: 'gattNotify' | 'gattDisconnected'; message: unknown }
    // The full list of open GATT connections; sent on every change, before the answer that caused it.
    | { t: 'conns'; list: GattConnectionInfo[] }
    // Address of the device a link setup is in flight for, null when it is over.
    | { t: 'link'; address: string | null }
    | { t: 'res'; id: number; result?: unknown; error?: ErrorPayload }
    // Heartbeat; `lagMs` is how late the event loop of the radio process ran.
    | { t: 'hb'; lagMs: number }
    | { t: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; msg: string }
    // The radio process cannot do its job (e.g. the scan cannot be started); the adapter restarts it.
    | { t: 'fail'; reason: string };

/** Payload of `setFilters`: the union of all subscription filters (empty = no scan needed). */
export interface SetFiltersPayload {
    filters: BleFilter[];
}

/** Result of `setFilters`. */
export interface SetFiltersResult {
    scanning: boolean;
}

/** The owner of the gateway's own requests to the radio process; no message sender may ever be this owner. */
export const INTERNAL_OWNER = 'adapter';

/** The longest diagnostic scan; a longer request is shortened to this. */
export const MAX_DIAG_MS = 600000;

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
export const HEARTBEAT_INTERVAL_MS = 1000;
export const HEARTBEAT_TIMEOUT_MS = 10000;
/** Advertisements are sent in bundles at this interval. */
export const AD_BATCH_MS = 100;
/** Waits before the 1st, 2nd, ... restart of the radio process in a row (the last one repeats). */
export const RESTART_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000, 60000];
/** A radio process that ran this long counts as stable: the restart series begins again. */
export const STABLE_RUN_MS = 300000;
/** How long a request waits for the radio process to become ready. */
export const READY_WAIT_MS = 15000;
/** A controller that stays away this long after it was ready restarts the radio process. */
export const POWER_LOSS_RESTART_MS = 15000;
/** On unload the adapter kills a radio process that has not exited after this long. */
export const UNLOAD_KILL_MS = 3000;
/** V8 heap limit of the radio process. */
export const WORKER_MAX_OLD_SPACE_MB = 128;
/** A device seen this recently is taken from the cache instead of scanning for it; the cache is pruned at this interval. */
export const PERIPHERAL_FRESH_MS = 30000;
/** A device that noble has not seen for this long (and that is not in use) is dropped from noble's internal tables. */
export const NOBLE_FORGET_MS = 600000;
/** A scan without any advertisement for this long is restarted. */
export const SCAN_SILENCE_MS = 60000;
