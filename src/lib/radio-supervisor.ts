// Supervision of the radio process, inside the adapter process: starts the
// child (which owns noble), sends it the filters and the requests, keeps a
// mirror of its GATT connections and restarts it when it hangs or dies.
//
// A restart is the same for every cause (no heartbeat, exit, `fail`, lost
// controller): the child is killed with SIGKILL, open requests end with
// RADIO_RESTART, the owners of the mirrored connections are told that the link
// is gone, and the next child starts after the next wait of the backoff series
// and after the old child has exited. The stored filters are sent to the new
// child as soon as it reports a powered-on controller.

import { fork } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import * as path from 'node:path';
import type { BleFilter, ControllerInfo, GattConnectionInfo } from '../types';
import type { WireAdvertisement } from './advertisement';
import { GATEWAY_STOPPING, GatewayError, RADIO_RESTARTING, RADIO_RESTART_ABORTED, fromErrorPayload } from './errors';
import {
    HEARTBEAT_TIMEOUT_MS,
    INTERNAL_OWNER,
    MAX_DIAG_MS,
    POWER_LOSS_RESTART_MS,
    READY_WAIT_MS,
    RESTART_BACKOFF_MS,
    STABLE_RUN_MS,
    UNLOAD_KILL_MS,
    WORKER_MAX_OLD_SPACE_MB,
    type ParentMessage,
    type RadioMethod,
    type SetFiltersResult,
    type WorkerMessage,
} from './radio-protocol';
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
    lastRestart?: { ts: number; reason: string; address?: string };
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

export const DEFAULT_SUPERVISOR_TIMING: SupervisorTiming = {
    heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
    checkIntervalMs: 1000,
    backoffMs: RESTART_BACKOFF_MS,
    stableMs: STABLE_RUN_MS,
    readyWaitMs: READY_WAIT_MS,
    powerLossMs: POWER_LOSS_RESTART_MS,
    unloadKillMs: UNLOAD_KILL_MS,
    requestSafetyMs: 120000,
    exitWaitMs: 10000,
    startupTimeoutMs: 30000,
    offStartupTimeoutMs: 300000,
};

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

/** Methods that start a stopped radio process. */
const STARTING_METHODS: readonly RadioMethod[] = ['gattConnect', 'diagScan', 'setFilters'];
/** At most this many stderr lines of one child are logged. */
const MAX_STDERR_LINES = 20;
const MAX_STDERR_LINE_LENGTH = 2000;
/** A round of the heartbeat check that comes this much later than planned means the adapter itself was blocked. */
const BLOCKED_TOLERANCE_MS = 1000;
/** The longest time the radio process gives the search and the link setup of a connect each. */
const MAX_CONNECT_PHASE_MS = 60000;
/** The longest delay a timer takes (32-bit signed). */
const MAX_TIMER_MS = 2 ** 31 - 1;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** One child process of the series. */
interface Child {
    proc: ChildLike;
    exited: boolean;
    /** Called once when the child has exited (a restart waits for it). */
    onExit?: () => void;
    /** The controller was powered on at some point. */
    wasReady: boolean;
    /** JSON of the filters last sent to this child. */
    filtersSent: string;
}

/** A request: waiting for the child to become ready, or sent and waiting for the answer. */
interface Request {
    method: RadioMethod;
    owner: string;
    payload: unknown;
    resolve(result: any): void;
    reject(e: Error): void;
    timer?: ioBroker.Timeout;
}

export class RadioSupervisor {
    private readonly log: MinimalLogger;
    private readonly timers: AdapterTimers;
    private readonly opts: RadioSupervisorOptions;
    private readonly timing: SupervisorTiming;
    private readonly now: () => number;
    private readonly spawnFn: (hciId: number) => ChildLike;

    private controller: number | string | undefined;
    private controllerSet = false;
    private hci = -1;

    private state: RadioState = 'stopped';
    private closed = false;
    private child: Child | undefined;
    private attempt: Promise<void> | undefined;

    private powerState = 'unknown';
    private scanning = false;
    private conns: GattConnectionInfo[] = [];
    private linkAddress: string | null = null;

    private filters: BleFilter[] = [];
    private nextId = 1;
    private readonly pending = new Map<number, Request>();
    private waiters: Request[] = [];

    private restarts = 0;
    private maxLagMs = 0;
    private lastRestart: RadioStatus['lastRestart'];
    // The wait series of restarts in a row.
    private consecutive = 0;
    private spawnedAt: number | undefined;
    private unavailableReason = '';
    private warnedUnavailable = false;

    private lastHb = 0;
    private lastCheck = 0;
    private checkTimer: ioBroker.Timeout | undefined;
    private powerLossTimer: ioBroker.Timeout | undefined;
    private restartTimer: ioBroker.Timeout | undefined;
    private startupTimer: ioBroker.Timeout | undefined;
    // Restarts in a row of a radio that was never ready (only the first one is warned about).
    private neverReadyRestarts = 0;
    // A restart happened since the radio was last ready.
    private restartedSinceReady = false;

    public constructor(options: RadioSupervisorOptions) {
        this.opts = options;
        this.log = options.log;
        this.timers = options.timers;
        this.timing = { ...DEFAULT_SUPERVISOR_TIMING, ...options.timing };
        this.now = options.now ?? Date.now;
        this.spawnFn = options.spawn ?? ((hciId: number): ChildLike => this.forkWorker(hciId));
    }

    // ---- public -----------------------------------------------------------

    /**
     * Starts the radio process unless it runs; the first call fixes the
     * controller. Resolves when the first attempt is over (child spawned, or
     * the controller could not be resolved and a retry is scheduled); never
     * rejects, requests report what is wrong.
     */
    public start(controller?: number | string): Promise<void> {
        if (!this.controllerSet) {
            this.controllerSet = true;
            this.controller = controller;
        }
        if (this.closed) {
            return Promise.resolve();
        }
        if (this.state === 'stopped') {
            return this.attemptStart();
        }
        return this.attempt ?? Promise.resolve();
    }

    public request<T = unknown>(method: RadioMethod, owner: string, payload: unknown): Promise<T> {
        if (this.closed || this.state === 'stopping') {
            return Promise.reject(new GatewayError('RADIO_UNAVAILABLE', GATEWAY_STOPPING));
        }
        if (!this.child) {
            // Nothing runs, so there is nothing to close; but what the owner has queued must not
            // reach the next process, whose epoch protection never saw this drop.
            if (method === 'dropOwner') {
                this.failWaitersOf(owner);
                return Promise.resolve({ closed: 0 } as T);
            }
            if (this.state === 'stopped' && !STARTING_METHODS.includes(method)) {
                const id = (payload as { connectionId?: unknown } | undefined)?.connectionId;
                return Promise.reject(new GatewayError('NOT_FOUND', `Unknown or closed connection "${String(id)}"`));
            }
        }
        return new Promise<T>((resolve, reject) => {
            const req: Request = { method, owner, payload, resolve, reject };
            if (this.state === 'ready' && this.child) {
                this.dispatch(this.child, req);
                return;
            }
            this.queue(req);
            if (this.state === 'stopped') {
                void this.attemptStart();
            }
        });
    }

    /** Stores the filters (the union of all subscriptions) and tells the radio process; resolves with whether the scan runs. */
    public async setFilters(filters: BleFilter[]): Promise<boolean> {
        this.filters = filters;
        if (this.closed) {
            return false;
        }
        if (!filters.length && this.state !== 'ready') {
            // Nobody needs a scan: do not start the process; a running one gets the empty list when it is ready.
            return false;
        }
        const result = await this.request<SetFiltersResult | undefined>('setFilters', INTERNAL_OWNER, { filters });
        return !!result?.scanning;
    }

    public isReady(): boolean {
        return this.state === 'ready';
    }

    public hciId(): number {
        return this.hci;
    }

    public controllerInfo(): ControllerInfo {
        return { hciId: this.hci, powerState: this.powerState, scanning: this.scanning };
    }

    public connections(): GattConnectionInfo[] {
        return this.conns.map(c => ({ ...c }));
    }

    public hasOwner(owner: string): boolean {
        return this.conns.some(c => c.owner === owner);
    }

    public status(): RadioStatus {
        const status: RadioStatus = {
            state: this.state,
            hciId: this.hci,
            restarts: this.restarts,
            maxLagMs: this.maxLagMs,
        };
        if (this.child?.proc.pid !== undefined) {
            status.pid = this.child.proc.pid;
        }
        if (this.lastRestart) {
            status.lastRestart = { ...this.lastRestart };
        }
        return status;
    }

    /** Asks the child to shut down, kills it after `unloadKillMs`; no restart follows. */
    public async stop(): Promise<void> {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.state = 'stopping';
        this.clearTimers();
        const stopping = (): GatewayError => new GatewayError('RADIO_UNAVAILABLE', GATEWAY_STOPPING);
        this.failAll(stopping);
        const child = this.child;
        this.child = undefined;
        if (child && !child.exited) {
            await new Promise<void>(resolve => {
                const wait: { timer?: ioBroker.Timeout } = {};
                const done = (): void => {
                    this.timers.clearTimeout(wait.timer);
                    child.onExit = undefined;
                    resolve();
                };
                child.onExit = done;
                wait.timer = this.timers.setTimeout(() => {
                    this.kill(child);
                    done();
                }, this.timing.unloadKillMs);
                try {
                    child.proc.send({ t: 'shutdown' });
                } catch {
                    // a broken channel: the kill below takes care of it
                }
            });
        }
        this.conns = [];
        this.linkAddress = null;
        this.state = 'stopped';
        this.changed();
    }

    // ---- start and restart ------------------------------------------------

    private attemptStart(): Promise<void> {
        const p: Promise<void> = this.doStart().finally(() => {
            if (this.attempt === p) {
                this.attempt = undefined;
            }
        });
        this.attempt = p;
        return p;
    }

    private async doStart(): Promise<void> {
        if (this.closed) {
            return;
        }
        this.setState('starting');
        let hci: number;
        try {
            hci = await this.opts.resolveHci(this.controller);
        } catch (e) {
            if (!this.closed) {
                this.onResolveFailed(errorText(e));
            }
            return;
        }
        if (this.closed) {
            return;
        }
        this.warnedUnavailable = false;
        this.hci = hci;
        try {
            this.spawnChild(hci);
        } catch (e) {
            // No child exists yet: the wait series continues without kill. It is a restart for the waiting requests.
            this.restartedSinceReady = true;
            this.restarts++;
            this.lastRestart = { ts: this.now(), reason: `cannot start: ${errorText(e)}` };
            const wait = this.nextWait();
            this.log.warn(`Bluetooth radio process cannot start, retry in ${wait / 1000} s: ${errorText(e)}`);
            this.setState('restarting');
            this.scheduleStart(wait, undefined);
        }
    }

    private onResolveFailed(reason: string): void {
        this.unavailableReason = reason;
        const wait = this.nextWait();
        const text = `Bluetooth controller is not available, retry in ${wait / 1000} s: ${reason}`;
        if (this.warnedUnavailable) {
            this.log.debug(text);
        } else {
            this.log.warn(text);
            this.warnedUnavailable = true;
        }
        this.setState('unavailable');
        this.scheduleStart(wait, undefined);
    }

    private spawnChild(hci: number): void {
        const proc = this.spawnFn(hci);
        const child: Child = { proc, exited: false, wasReady: false, filtersSent: '[]' };
        this.child = child;
        proc.on('message', (msg: WorkerMessage) => this.onMessage(child, msg));
        proc.on('exit', (code: number | null, signal: string | null) => this.onExit(child, code, signal));
        proc.on('error', (e: Error) => this.onError(child, e));
        this.powerState = 'unknown';
        this.scanning = false;
        this.spawnedAt = this.now();
        this.lastHb = this.spawnedAt;
        this.lastCheck = this.spawnedAt;
        this.setState('starting');
        this.scheduleCheck();
        this.scheduleStartupCheck(child, this.timing.startupTimeoutMs, false);
        this.sendTo(child, { t: 'init', hciId: hci, debug: !!this.opts.debug(), title: this.opts.title });
    }

    /** Wait before the next start; starts the series again after a stable run. */
    private nextWait(): number {
        if (this.spawnedAt !== undefined && this.now() - this.spawnedAt >= this.timing.stableMs) {
            this.consecutive = 0;
        }
        this.spawnedAt = undefined;
        const list = this.timing.backoffMs;
        const wait = list[Math.min(this.consecutive, list.length - 1)];
        this.consecutive++;
        return wait;
    }

    /** The next start follows after `wait` ms and after the exit of `old`. */
    private scheduleStart(wait: number, old: Child | undefined): void {
        this.timers.clearTimeout(this.restartTimer);
        this.restartTimer = this.timers.setTimeout(() => {
            this.restartTimer = undefined;
            if (this.closed) {
                return;
            }
            if (!old || old.exited) {
                void this.attemptStart();
                return;
            }
            const go = (): void => {
                this.timers.clearTimeout(this.restartTimer);
                this.restartTimer = undefined;
                old.onExit = undefined;
                if (!this.closed) {
                    void this.attemptStart();
                }
            };
            old.onExit = go;
            this.restartTimer = this.timers.setTimeout(() => {
                this.log.warn('The previous Bluetooth radio process did not exit, starting the next one anyway');
                go();
            }, this.timing.exitWaitMs);
        }, wait);
    }

    /** A child that is not ready by then is restarted; a disabled controller gets the longer time. */
    private scheduleStartupCheck(child: Child, ms: number, final: boolean): void {
        this.timers.clearTimeout(this.startupTimer);
        this.startupTimer = this.timers.setTimeout(() => {
            this.startupTimer = undefined;
            if (child !== this.child || this.closed || child.wasReady) {
                return;
            }
            if (!final && this.powerState === 'poweredOff') {
                const rest = this.timing.offStartupTimeoutMs - this.timing.startupTimeoutMs;
                if (rest > 0) {
                    this.scheduleStartupCheck(child, rest, true);
                    return;
                }
            }
            this.restart(`controller hci${this.hci} did not become ready (state=${this.powerState})`, true);
        }, ms);
    }

    private restart(reason: string, neverReady = false): void {
        const child = this.child;
        if (!child || this.closed) {
            return;
        }
        this.child = undefined;
        this.clearTimers();
        const wait = this.nextWait();
        const text = `Bluetooth radio process restarts in ${wait / 1000} s: ${reason}`;
        if (neverReady && this.neverReadyRestarts > 0) {
            this.log.debug(text);
        } else {
            this.log.warn(text);
        }
        if (neverReady) {
            this.neverReadyRestarts++;
        }
        this.restartedSinceReady = true;
        this.restarts++;
        this.lastRestart = { ts: this.now(), reason };
        if (this.linkAddress) {
            this.lastRestart.address = this.linkAddress;
        }
        this.kill(child);
        this.failPending(() => new GatewayError('RADIO_RESTART', RADIO_RESTART_ABORTED));
        const dropped = this.conns;
        this.conns = [];
        this.linkAddress = null;
        this.powerState = 'unknown';
        this.scanning = false;
        for (const c of dropped) {
            this.safely(() =>
                this.opts.onPush(c.owner, 'gattDisconnected', {
                    connectionId: c.connectionId,
                    address: c.address,
                    reason: 'radio restarted',
                }),
            );
        }
        this.setState('restarting');
        this.scheduleStart(wait, child);
    }

    private kill(child: Child): void {
        try {
            child.proc.kill('SIGKILL');
        } catch {
            // already gone
        }
    }

    // ---- events of the child ----------------------------------------------

    private onExit(child: Child, code: number | null, signal: string | null): void {
        child.exited = true;
        const onExit = child.onExit;
        child.onExit = undefined;
        if (child === this.child && !this.closed) {
            this.restart(`radio process exited (${signal ? `signal ${signal}` : `code ${String(code)}`})`);
        }
        onExit?.();
    }

    private onError(child: Child, e: Error): void {
        if (child.proc.pid === undefined) {
            // The process was never created: there will be no `exit`.
            child.exited = true;
        }
        if (child === this.child && !this.closed) {
            this.restart(`radio process error: ${errorText(e)}`);
        } else {
            this.log.debug(`Error of a former radio process: ${errorText(e)}`);
        }
        if (child.exited) {
            const onExit = child.onExit;
            child.onExit = undefined;
            onExit?.();
        }
    }

    private onMessage(child: Child, msg: WorkerMessage): void {
        if (child !== this.child || !msg || typeof msg !== 'object') {
            return;
        }
        try {
            this.handleMessage(child, msg);
        } catch (e) {
            // Nothing a child sends may throw into the event loop of the adapter.
            this.log.error(`Error handling a message of the radio process: ${errorText(e)}`);
        }
    }

    private handleMessage(child: Child, msg: WorkerMessage): void {
        switch (msg.t) {
            case 'hb':
                this.lastHb = this.now();
                if (typeof msg.lagMs === 'number' && msg.lagMs > this.maxLagMs) {
                    this.maxLagMs = msg.lagMs;
                }
                break;
            case 'res':
                this.onResponse(msg);
                break;
            case 'state':
                this.onState(child, String(msg.powerState), !!msg.scanning);
                break;
            case 'ads':
                if (Array.isArray(msg.ads)) {
                    this.safely(() => this.opts.onAds(msg.ads));
                }
                break;
            case 'push':
                if (typeof msg.to === 'string') {
                    this.safely(() => this.opts.onPush(msg.to, msg.command, msg.message));
                }
                break;
            case 'conns':
                if (Array.isArray(msg.list)) {
                    this.conns = msg.list;
                    this.changed();
                }
                break;
            case 'link':
                this.linkAddress = typeof msg.address === 'string' ? msg.address : null;
                break;
            case 'log':
                this.onLog(msg.level, String(msg.msg));
                break;
            case 'fail':
                this.restart(String(msg.reason));
                break;
            default:
                break;
        }
    }

    private onLog(level: string, msg: string): void {
        switch (level) {
            case 'debug':
                this.log.debug(msg);
                break;
            case 'warn':
                this.log.warn(msg);
                break;
            case 'error':
                this.log.error(msg);
                break;
            default:
                this.log.info(msg);
        }
    }

    private onResponse(msg: Extract<WorkerMessage, { t: 'res' }>): void {
        const req = this.pending.get(msg.id);
        if (!req) {
            return;
        }
        this.pending.delete(msg.id);
        this.timers.clearTimeout(req.timer);
        if (msg.error) {
            req.reject(fromErrorPayload(msg.error));
        } else {
            req.resolve(msg.result);
        }
    }

    private onState(child: Child, powerState: string, scanning: boolean): void {
        const moved = powerState !== this.powerState || scanning !== this.scanning;
        this.powerState = powerState;
        this.scanning = scanning;
        if (powerState === 'poweredOn') {
            if (this.powerLossTimer) {
                this.timers.clearTimeout(this.powerLossTimer);
                this.powerLossTimer = undefined;
                this.log.info(`Bluetooth controller hci${this.hci} is back`);
            }
            child.wasReady = true;
            this.timers.clearTimeout(this.startupTimer);
            this.startupTimer = undefined;
            if (this.state !== 'ready') {
                this.neverReadyRestarts = 0;
                this.restartedSinceReady = false;
                this.setState('ready');
                this.releaseWaiters(child);
                this.syncFilters(child);
            }
        } else {
            if (this.state === 'ready') {
                this.setState('starting');
            }
            if (child.wasReady && !this.powerLossTimer) {
                this.log.warn(
                    `Bluetooth controller hci${this.hci} is ${powerState}; ` +
                        `the radio process restarts if it is not back within ${this.timing.powerLossMs / 1000} s`,
                );
                this.powerLossTimer = this.timers.setTimeout(() => {
                    this.powerLossTimer = undefined;
                    this.restart(`controller hci${this.hci} is ${this.powerState}`);
                }, this.timing.powerLossMs);
            }
        }
        if (moved) {
            this.changed();
        }
    }

    // ---- requests ---------------------------------------------------------

    private releaseWaiters(child: Child): void {
        const list = this.waiters;
        this.waiters = [];
        for (const req of list) {
            this.timers.clearTimeout(req.timer);
            req.timer = undefined;
            try {
                this.dispatch(child, req);
            } catch (e) {
                // One request that cannot be dispatched must not strand the others.
                req.reject(e instanceof Error ? e : new Error(errorText(e)));
            }
        }
    }

    /** Sends the stored filters to a child that has not got them yet (after a restart, or when they changed meanwhile). */
    private syncFilters(child: Child): void {
        if (child.filtersSent === JSON.stringify(this.filters)) {
            return;
        }
        this.request('setFilters', INTERNAL_OWNER, { filters: this.filters }).catch(e => {
            this.log.debug(`Sending the filters to the radio process failed: ${errorText(e)}`);
        });
    }

    /** The request waits for the child to become ready, at most `readyWaitMs`. */
    private queue(req: Request): void {
        req.timer = this.timers.setTimeout(() => this.onWaiterTimeout(req), this.timing.readyWaitMs);
        this.waiters.push(req);
    }

    private dispatch(child: Child, req: Request): void {
        if (child !== this.child || this.state !== 'ready') {
            // The child went away while the waiting requests were released: wait for the next one.
            this.queue(req);
            return;
        }
        const id = this.nextId++;
        if (req.method === 'setFilters') {
            const filters = (req.payload as { filters?: unknown } | undefined)?.filters;
            if (Array.isArray(filters)) {
                child.filtersSent = JSON.stringify(filters);
            }
        }
        let ms = this.timing.requestSafetyMs;
        if (req.method === 'diagScan') {
            // The radio process caps the scan at MAX_DIAG_MS.
            const scanMs = Number((req.payload as { ms?: unknown } | undefined)?.ms);
            if (Number.isFinite(scanMs) && scanMs > 0) {
                ms += Math.min(scanMs, MAX_DIAG_MS);
            }
        }
        if (req.method === 'gattConnect') {
            // The radio process may take the times the request asked for (each at most 60 s).
            const p = req.payload as { discoverTimeoutMs?: unknown; connectTimeoutMs?: unknown } | undefined;
            for (const value of [p?.discoverTimeoutMs, p?.connectTimeoutMs]) {
                const asked = parseInt(String(value), 10);
                if (Number.isFinite(asked) && asked > 0) {
                    ms += Math.min(asked, MAX_CONNECT_PHASE_MS);
                }
            }
        }
        // Timers longer than 32 bits throw (js-controller) or fire at once (Node).
        ms = Math.min(ms, MAX_TIMER_MS);
        req.timer = this.timers.setTimeout(() => {
            if (this.pending.delete(id)) {
                req.reject(new GatewayError('INTERNAL', `Radio request ${req.method} got no answer within ${ms} ms`));
            }
        }, ms);
        this.pending.set(id, req);
        const sent = this.sendTo(child, { t: 'req', id, method: req.method, owner: req.owner, payload: req.payload });
        if (!sent && this.pending.delete(id)) {
            this.timers.clearTimeout(req.timer);
            req.reject(new GatewayError('RADIO_RESTART', RADIO_RESTART_ABORTED));
        }
    }

    /** Sends a message; a closed or broken channel restarts the child. */
    private sendTo(child: Child, msg: ParentMessage): boolean {
        try {
            if (!child.proc.connected) {
                throw new Error('the IPC channel is closed');
            }
            // false only means a congested queue: the message is still sent.
            child.proc.send(msg);
            return true;
        } catch (e) {
            this.restart(`cannot send to the radio process: ${errorText(e)}`);
            return false;
        }
    }

    private onWaiterTimeout(req: Request): void {
        const i = this.waiters.indexOf(req);
        if (i < 0) {
            return;
        }
        this.waiters.splice(i, 1);
        // RADIO_UNAVAILABLE: the controller is known to be missing or off; otherwise the radio is on its way back.
        const known =
            this.state === 'unavailable' ||
            (!!this.child && this.powerState !== 'unknown' && this.powerState !== 'poweredOn');
        if (!known && this.restartedSinceReady) {
            req.reject(new GatewayError('RADIO_RESTART', RADIO_RESTARTING));
        } else {
            req.reject(new GatewayError('RADIO_UNAVAILABLE', this.notReadyReason()));
        }
    }

    private notReadyReason(): string {
        if (this.state === 'unavailable') {
            return this.unavailableReason;
        }
        if (this.child && this.powerState !== 'unknown' && this.powerState !== 'poweredOn') {
            return `Bluetooth adapter not powered on (state=${this.powerState})`;
        }
        return 'Bluetooth radio process is not ready';
    }

    /** Rejects the requests sent to the child. */
    private failPending(error: () => Error): void {
        const list = [...this.pending.values()];
        this.pending.clear();
        for (const req of list) {
            this.timers.clearTimeout(req.timer);
            req.reject(error());
        }
    }

    /** Ends the requests an owner has queued for the next process (its instance is gone). */
    private failWaitersOf(owner: string): void {
        const gone = this.waiters.filter(req => req.owner === owner);
        if (!gone.length) {
            return;
        }
        this.waiters = this.waiters.filter(req => req.owner !== owner);
        for (const req of gone) {
            this.timers.clearTimeout(req.timer);
            req.timer = undefined;
            req.reject(
                new GatewayError('NOT_FOUND', `Request ${req.method} of ${owner} was closed: its owner is gone`),
            );
        }
    }

    private failAll(error: () => Error): void {
        this.failPending(error);
        const list = this.waiters;
        this.waiters = [];
        for (const req of list) {
            this.timers.clearTimeout(req.timer);
            req.reject(error());
        }
    }

    // ---- heartbeat check --------------------------------------------------

    private scheduleCheck(): void {
        this.timers.clearTimeout(this.checkTimer);
        this.checkTimer = this.timers.setTimeout(() => this.check(), this.timing.checkIntervalMs);
    }

    private check(): void {
        this.checkTimer = undefined;
        const child = this.child;
        if (!child || this.closed) {
            return;
        }
        const t = this.now();
        const late = t - this.lastCheck;
        this.lastCheck = t;
        if (late > this.timing.checkIntervalMs + BLOCKED_TOLERANCE_MS) {
            // This process was blocked itself: the heartbeats may still be unread in the channel.
            // Only the blocked time is credited, so a worker that hangs while this process is
            // blocked again and again is still killed after enough unblocked time.
            this.log.debug(`Crediting a heartbeat check, this process was blocked for ${late} ms`);
            // Never past the present: a heartbeat processed after the block must not push it into the future.
            this.lastHb = Math.min(t, this.lastHb + (late - this.timing.checkIntervalMs));
        }
        if (t - this.lastHb > this.timing.heartbeatTimeoutMs) {
            this.restart(`no heartbeat for ${Math.round((t - this.lastHb) / 1000)} s`);
            return;
        }
        this.scheduleCheck();
    }

    // ---- helpers ----------------------------------------------------------

    private setState(state: RadioState): void {
        if (this.state !== state) {
            this.state = state;
            this.changed();
        }
    }

    private changed(): void {
        this.safely(() => this.opts.onChange());
    }

    private safely(fn: () => void): void {
        try {
            fn();
        } catch (e) {
            this.log.error(`Error in a radio supervisor callback: ${errorText(e)}`);
        }
    }

    private clearTimers(): void {
        this.timers.clearTimeout(this.checkTimer);
        this.checkTimer = undefined;
        this.timers.clearTimeout(this.powerLossTimer);
        this.powerLossTimer = undefined;
        this.timers.clearTimeout(this.restartTimer);
        this.restartTimer = undefined;
        this.timers.clearTimeout(this.startupTimer);
        this.startupTimer = undefined;
    }

    private forkWorker(_hciId: number): ChildLike {
        const workerPath = this.opts.workerPath ?? path.join(__dirname, 'radio-worker.js');
        const proc = fork(workerPath, [], {
            // Own flags only: the debug and inspector flags of this process are not inherited.
            execArgv: [`--max-old-space-size=${WORKER_MAX_OLD_SPACE_MB}`],
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
            serialization: 'json',
        });
        // Whatever ends this process (unload, crash, process.exit), a radio process whose event loop
        // hangs cannot end itself on the closed IPC channel. The exit handler runs synchronously.
        const killOnExit = (): void => {
            try {
                proc.kill('SIGKILL');
            } catch {
                // already gone
            }
        };
        process.on('exit', killOnExit);
        const forget = (): void => {
            process.removeListener('exit', killOnExit);
        };
        proc.once('exit', forget);
        proc.once('error', () => {
            if (proc.pid === undefined) {
                forget();
            }
        });
        let lines = 0;
        let rest = '';
        const line = (text: string): void => {
            if (text.trim() && lines < MAX_STDERR_LINES) {
                lines++;
                this.log.warn(`Radio process stderr: ${text.slice(0, MAX_STDERR_LINE_LENGTH)}`);
            }
        };
        proc.stderr?.setEncoding('utf8');
        proc.stderr?.on('data', (chunk: string) => {
            rest += chunk;
            const parts = rest.split('\n');
            rest = parts.pop() ?? '';
            parts.forEach(line);
            if (rest.length > MAX_STDERR_LINE_LENGTH) {
                line(rest);
                rest = '';
            }
        });
        proc.stderr?.on('end', () => line(rest));
        proc.stderr?.on('error', () => undefined);
        return proc;
    }
}
