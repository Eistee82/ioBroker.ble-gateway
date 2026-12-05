import { type GattTiming } from './gatt-proxy';
import { type ParentMessage, type RadioMethod, type WorkerMessage } from './radio-protocol';
import { type ScanTiming } from './scanner';
import type { AdapterTimers } from './timers';
export interface EngineOptions {
    timers: AdapterTimers;
    /** Send `log` messages of level debug (otherwise they are dropped). */
    debug: boolean;
    /** Cache freshness, interval of the housekeeping tick (cache pruning, silence check). */
    peripheralFreshMs?: number;
    /** A device noble has not seen for this long (and that is not in use) is dropped from noble's tables. */
    nobleForgetMs?: number;
    /** A scan without advertisements for this long is restarted, then reported as failed. */
    silenceMs?: number;
    /** Interval of the advertisement bundles. */
    adBatchMs?: number;
    /** How long shutdown() waits for the scan stop and the disconnects at most. */
    shutdownWaitMs?: number;
    scanTiming?: Partial<ScanTiming>;
    gattTiming?: Partial<GattTiming>;
}
/** Counters of things that were dropped or failed, for tests and diagnostics. */
export interface EngineStats {
    /** Exceptions thrown while handling one advertisement (the advertisement is lost). */
    adErrors: number;
    /** Bundles dropped because the IPC channel was congested. */
    droppedBatches: number;
    /** Advertisements dropped because a bundle would have grown too large. */
    droppedAds: number;
    /** Scan restarts triggered by the silence watchdog. */
    scanRestarts: number;
}
type Send = (msg: WorkerMessage) => boolean;
export declare class RadioEngine {
    private readonly noble;
    private readonly sendFn;
    private readonly timers;
    private readonly debug;
    private readonly freshMs;
    private readonly forgetMs;
    private readonly silenceMs;
    private readonly adBatchMs;
    private readonly shutdownWaitMs;
    private readonly log;
    private readonly scanner;
    private readonly gatt;
    private readonly advHandler;
    private readonly stateListener;
    private stopped;
    private filters;
    private readonly devices;
    private readonly finders;
    private readonly nobleSeen;
    private nobleWarned;
    private diag;
    private diagTimer;
    private diagAbort;
    private pending;
    private batchTimer;
    private dropNext;
    private readonly counters;
    private readonly lastLogAt;
    private lastState;
    private tickTimer;
    private sawAdvertisement;
    private runRestarted;
    private downRestarted;
    private silenceWarned;
    private silenceFailed;
    constructor(noble: any, send: Send, options: EngineOptions);
    /** Counters of dropped and failed things. */
    stats(): EngineStats;
    /** Answers a message of the adapter process; requests are answered with `res`. */
    handle(msg: ParentMessage): void;
    request(method: RadioMethod, owner: string, payload: unknown): Promise<unknown>;
    /**
     * Stop everything. The scan stop can take up to twice the operation
     * timeout behind a pending start, so it runs next to the disconnects and
     * this waits for both only for `shutdownWaitMs`.
     */
    shutdown(): Promise<void>;
    private post;
    private emitLog;
    private logThrottled;
    private fail;
    private sendState;
    private wantScan;
    private syncScan;
    private syncScanInBackground;
    private setFilters;
    private discardAds;
    private diagScan;
    private onAdvertisement;
    private processAdvertisement;
    private flushAds;
    private lastRssi;
    private nobleKnows;
    private findPeripheral;
    private tick;
    private forgetNobleDevices;
    private checkSilence;
    private failSilence;
}
export {};
