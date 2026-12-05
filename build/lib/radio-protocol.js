"use strict";
// Protocol between the adapter process and the radio process (the child that
// owns noble). Messages are plain JSON objects sent over Node's IPC channel;
// every one carries a type tag `t`.
//
// Adapter -> radio:  init, req (one answer each, matched by id), shutdown
// Radio -> adapter:  res (answer to a req), state, ads, push, conns, link, hb, log, fail
Object.defineProperty(exports, "__esModule", { value: true });
exports.SCAN_SILENCE_MS = exports.NOBLE_FORGET_MS = exports.PERIPHERAL_FRESH_MS = exports.WORKER_MAX_OLD_SPACE_MB = exports.UNLOAD_KILL_MS = exports.POWER_LOSS_RESTART_MS = exports.READY_WAIT_MS = exports.STABLE_RUN_MS = exports.RESTART_BACKOFF_MS = exports.AD_BATCH_MS = exports.HEARTBEAT_TIMEOUT_MS = exports.HEARTBEAT_INTERVAL_MS = exports.MAX_DIAG_MS = exports.INTERNAL_OWNER = void 0;
/** The owner of the gateway's own requests to the radio process; no message sender may ever be this owner. */
exports.INTERNAL_OWNER = 'adapter';
/** The longest diagnostic scan; a longer request is shortened to this. */
exports.MAX_DIAG_MS = 600000;
/** Heartbeat every second; the adapter kills a radio process that is silent for HEARTBEAT_TIMEOUT_MS. */
exports.HEARTBEAT_INTERVAL_MS = 1000;
exports.HEARTBEAT_TIMEOUT_MS = 10000;
/** Advertisements are sent in bundles at this interval. */
exports.AD_BATCH_MS = 100;
/** Waits before the 1st, 2nd, ... restart of the radio process in a row (the last one repeats). */
exports.RESTART_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000, 60000];
/** A radio process that ran this long counts as stable: the restart series begins again. */
exports.STABLE_RUN_MS = 300000;
/** How long a request waits for the radio process to become ready. */
exports.READY_WAIT_MS = 15000;
/** A controller that stays away this long after it was ready restarts the radio process. */
exports.POWER_LOSS_RESTART_MS = 15000;
/** On unload the adapter kills a radio process that has not exited after this long. */
exports.UNLOAD_KILL_MS = 3000;
/** V8 heap limit of the radio process. */
exports.WORKER_MAX_OLD_SPACE_MB = 128;
/** A device seen this recently is taken from the cache instead of scanning for it; the cache is pruned at this interval. */
exports.PERIPHERAL_FRESH_MS = 30000;
/** A device that noble has not seen for this long (and that is not in use) is dropped from noble's internal tables. */
exports.NOBLE_FORGET_MS = 600000;
/** A scan without any advertisement for this long is restarted. */
exports.SCAN_SILENCE_MS = 60000;
//# sourceMappingURL=radio-protocol.js.map