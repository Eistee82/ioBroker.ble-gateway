import type { AdapterTimers } from './timers';
interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}
/** Normalised advertisement, binary fields kept as Buffers (converted to HEX later). */
export interface Advertisement {
    address: string;
    addressType: string;
    rssi: number;
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    manufacturerData?: Buffer;
    serviceData?: {
        uuid: string;
        data: Buffer;
    }[];
}
/** Receives every advertisement while scanning, plus noble's peripheral object for it. */
export type AdvertisementHandler = (adv: Advertisement, peripheral: any) => void;
export interface ScanTiming {
    /** Timeout of one scan start or stop call into noble. */
    opTimeoutMs: number;
    /** Waits before the 1st, 2nd, ... retry of a failed start. */
    retryDelaysMs: number[];
    /** Quiet time after the last stop caused by the stack before the scan is restarted. */
    externalStopDebounceMs: number;
}
export declare const DEFAULT_SCAN_TIMING: ScanTiming;
export interface ScannerOptions {
    timing?: Partial<ScanTiming>;
    /** Called once when the scan could not be started even after all retries. */
    onScanFailed?: (reason: string) => void;
    /** Called on every change of isScanning(). */
    onChange?: () => void;
}
export declare class BleScanner {
    private readonly noble;
    private readonly log;
    private readonly timers;
    private scanning;
    private wanted;
    private suspendCount;
    private announced;
    private readonly timing;
    private readonly onScanFailed?;
    private readonly onChange?;
    private failedStarts;
    private failureReported;
    private retryTimer;
    private debounceTimer;
    private ops;
    private onAdv;
    private onDiscover;
    private scanStartedAt;
    private lastAdvAt;
    private downSince;
    private powerLosses;
    private needsReset;
    private lastDiscoverErrorAt;
    private discoverErrors;
    constructor(noble: any, log: MinimalLogger, timers: AdapterTimers, options?: ScannerOptions);
    getPowerState(): string;
    isPoweredOn(): boolean;
    isScanning(): boolean;
    waitPoweredOn(timeoutMs?: number): Promise<void>;
    isSuspended(): boolean;
    /**
     * How long the scan has been silent, in ms, for the watchdog. While
     * scanning: the time since the last advertisement (or the scan start). A
     * controller can refuse "scan enable" while noble still believes it scans —
     * then nothing arrives and only a restart helps. While the scan is wanted
     * and not suspended but not running (the stack keeps stopping it, or it
     * cannot be started): the time it has been down. Otherwise 0.
     */
    silentMs(): number;
    private markDown;
    /** Stop and start the running scan again (no-op if it is not running). */
    restart(): Promise<void>;
    /**
     * Want continuous scanning. `allowDuplicates=true` so repeated advertisements
     * from the same device keep flowing — essential for streaming sensors/beacons.
     * Resolves once the scan runs (or stays paused while suspended).
     */
    start(onAdvertisement: AdvertisementHandler): Promise<void>;
    /** No longer want scanning. The HCI socket stays bound but idle. */
    stop(): Promise<void>;
    /** Pause scanning (nestable). Resolves once the scan has actually stopped. */
    suspend(): Promise<void>;
    /** Undo one suspend(). Scanning resumes when the last suspend is undone and it is still wanted. */
    resume(): Promise<void>;
    private reconcile;
    private sync;
    private reconcileInBackground;
    private clearTimer;
    private setScanning;
    /** Run a noble call, but give up waiting for it after the operation timeout. */
    private withTimeout;
    private handleExternalScanStop;
    private handleDiscover;
    private logDiscoverError;
    private doStart;
    private resetNoble;
    private handleStartFailure;
    private detachDiscover;
    private doStop;
}
export {};
