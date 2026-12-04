import type { EventEmitter } from 'node:events';
import type { BleFilter, ControllerInfo, GattConnectionInfo } from '../types';
import type { WireAdvertisement } from './advertisement';
import { type ParentMessage, type RadioMethod } from './radio-protocol';
import type { AdapterTimers } from './timers';
export interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}
/** What the supervisor needs from the child process (a ChildProcess forked with an IPC channel fits). */
export interface ChildLike extends EventEmitter {
    pid?: number;
    connected: boolean;
    send(msg: ParentMessage): boolean;
    kill(signal?: NodeJS.Signals): boolean;
}
export type RadioState = 'stopped' | 'starting' | 'ready' | 'unavailable' | 'restarting' | 'stopping';
export interface RadioStatus {
    state: RadioState;
    pid?: number;
    hciId: number;
    restarts: number;
    maxLagMs: number;
    lastRestart?: {
        ts: number;
        reason: string;
        address?: string;
    };
}
export interface SupervisorTiming {
    /** No heartbeat for this long: the child is killed. */
    heartbeatTimeoutMs: number;
    /** Interval of the heartbeat check. */
    checkIntervalMs: number;
    /** Waits before the 1st, 2nd, ... restart in a row (the last one repeats). */
    backoffMs: number[];
    /** A child that ran this long counts as stable: the series begins again. */
    stableMs: number;
    /** How long a request waits for the child to become ready. */
    readyWaitMs: number;
    /** A controller that stays away this long after it was ready restarts the child. */
    powerLossMs: number;
    /** On stop() a child that has not exited after this long is killed. */
    unloadKillMs: number;
    /** A request that got no answer after this long ends with INTERNAL. */
    requestSafetyMs: number;
    /** A restart starts the next child at the latest this long after the kill, exit or not. */
    exitWaitMs: number;
    /** A child that has not reported a powered-on controller this long after its spawn is restarted. */
    startupTimeoutMs: number;
    /** The same, when the last reported power state is poweredOff (noble notices a controller that comes up later). */
    offStartupTimeoutMs: number;
}
export declare const DEFAULT_SUPERVISOR_TIMING: SupervisorTiming;
export interface RadioSupervisorOptions {
    log: MinimalLogger;
    timers: AdapterTimers;
    /** Process title of the child. */
    title: string;
    /** Resolves the configured controller (hciX index or MAC) to the current hciX index; rejects when there is none. */
    resolveHci(controller: number | string | undefined): Promise<number>;
    debug(): boolean;
    onAds(ads: WireAdvertisement[]): void;
    onPush(to: string, command: string, message: unknown): void;
    /** State, power state, scanning or the connections changed. */
    onChange(): void;
    spawn?: (hciId: number) => ChildLike;
    workerPath?: string;
    timing?: Partial<SupervisorTiming>;
    now?: () => number;
}
export declare class RadioSupervisor {
    private readonly log;
    private readonly timers;
    private readonly opts;
    private readonly timing;
    private readonly now;
    private readonly spawnFn;
    private controller;
    private controllerSet;
    private hci;
    private state;
    private closed;
    private child;
    private attempt;
    private powerState;
    private scanning;
    private conns;
    private linkAddress;
    private filters;
    private nextId;
    private readonly pending;
    private waiters;
    private restarts;
    private maxLagMs;
    private lastRestart;
    private consecutive;
    private spawnedAt;
    private unavailableReason;
    private warnedUnavailable;
    private lastHb;
    private lastCheck;
    private checkTimer;
    private powerLossTimer;
    private restartTimer;
    private startupTimer;
    private neverReadyRestarts;
    private restartedSinceReady;
    constructor(options: RadioSupervisorOptions);
    /**
     * Starts the radio process unless it runs; the first call fixes the
     * controller. Resolves when the first attempt is over (child spawned, or
     * the controller could not be resolved and a retry is scheduled); never
     * rejects, requests report what is wrong.
     */
    start(controller?: number | string): Promise<void>;
    request<T = unknown>(method: RadioMethod, owner: string, payload: unknown): Promise<T>;
    /** Stores the filters (the union of all subscriptions) and tells the radio process; resolves with whether the scan runs. */
    setFilters(filters: BleFilter[]): Promise<boolean>;
    isReady(): boolean;
    hciId(): number;
    controllerInfo(): ControllerInfo;
    connections(): GattConnectionInfo[];
    hasOwner(owner: string): boolean;
    status(): RadioStatus;
    /** Asks the child to shut down, kills it after `unloadKillMs`; no restart follows. */
    stop(): Promise<void>;
    private attemptStart;
    private doStart;
    private onResolveFailed;
    private spawnChild;
    /** Wait before the next start; starts the series again after a stable run. */
    private nextWait;
    /** The next start follows after `wait` ms and after the exit of `old`. */
    private scheduleStart;
    /** A child that is not ready by then is restarted; a disabled controller gets the longer time. */
    private scheduleStartupCheck;
    private restart;
    private kill;
    private onExit;
    private onError;
    private onMessage;
    private handleMessage;
    private onLog;
    private onResponse;
    private onState;
    private releaseWaiters;
    /** Sends the stored filters to a child that has not got them yet (after a restart, or when they changed meanwhile). */
    private syncFilters;
    /** The request waits for the child to become ready, at most `readyWaitMs`. */
    private queue;
    private dispatch;
    /** Sends a message; a closed or broken channel restarts the child. */
    private sendTo;
    private onWaiterTimeout;
    private notReadyReason;
    /** Rejects the requests sent to the child. */
    private failPending;
    /** Ends the requests an owner has queued for the next process (its instance is gone). */
    private failWaitersOf;
    private failAll;
    private scheduleCheck;
    private check;
    private setState;
    private changed;
    private safely;
    private clearTimers;
    private forkWorker;
}
