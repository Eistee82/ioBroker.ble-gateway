// The logic of the radio process: owns noble (injected, so it can be faked in
// tests), the scanner, the GATT proxy, the cache of seen devices and the
// diagnostic scan, and talks to the adapter process through `send` and
// `handle` using the messages of radio-protocol.ts.
//
// What it does for the adapter:
//   - scans while someone needs it: the union of all subscription filters is
//     not empty, a diagnostic scan runs, or a gattConnect waits for its device;
//   - forwards the advertisements that match the filter union, bundled;
//   - answers requests (GATT operations, filters, diagnostic scan);
//   - reports controller state, connections and the link setup in flight;
//   - watches the scan for silence and reports `fail` when it cannot be
//     brought back (the adapter then restarts this whole process).
// noble stays free of any decision about repeating or refusing connects.

import type { BleFilter, GattConnectPayload } from '../types';
import { matchesAny, normalizeFilter, toWire, type WireAdvertisement } from './advertisement';
import { GATEWAY_STOPPING, GatewayError, toErrorPayload } from './errors';
import { GattProxy, type GattTiming } from './gatt-proxy';
import {
    AD_BATCH_MS,
    MAX_DIAG_MS,
    NOBLE_FORGET_MS,
    PERIPHERAL_FRESH_MS,
    SCAN_SILENCE_MS,
    type DiagScanDevice,
    type DropOwnerResult,
    type ParentMessage,
    type RadioMethod,
    type SetFiltersResult,
    type WorkerMessage,
} from './radio-protocol';
import { BleScanner, type Advertisement, type ScanTiming } from './scanner';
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
type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface CachedDevice {
    peripheral: any;
    lastSeen: number;
    rssi: number;
}

/** A gattConnect waiting for its device to advertise. */
interface Finder {
    found(peripheral: any): void;
    abort(error: Error): void;
}

const LOG_THROTTLE_MS = 60000;
// More than this in one 100 ms bundle cannot come from a controller; it only happens when this process stalls.
const MAX_PENDING_ADS = 2000;
const DEFAULT_SHUTDOWN_WAIT_MS = 2000;

const isPlainObject = (v: unknown): boolean => Object.prototype.toString.call(v) === '[object Object]';

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class RadioEngine {
    private readonly noble: any;
    private readonly sendFn: Send;
    private readonly timers: AdapterTimers;
    private readonly debug: boolean;
    private readonly freshMs: number;
    private readonly forgetMs: number;
    private readonly silenceMs: number;
    private readonly adBatchMs: number;
    private readonly shutdownWaitMs: number;
    private readonly log: Record<LogLevel, (msg: string) => void>;
    private readonly scanner: BleScanner;
    private readonly gatt: GattProxy;
    private readonly advHandler = (adv: Advertisement, peripheral: any): void => this.onAdvertisement(adv, peripheral);
    private readonly stateListener = (state?: string): void => {
        // Judged by the state noble reports, not by the scanner, which only knows it if its own listener ran first.
        if (state !== 'poweredOn') {
            // noble throws its peripherals away when the controller goes: a connect to one of ours would
            // open a link that noble does not know, and nobody would own it.
            this.devices.clear();
        }
        this.sendState();
    };

    private stopped = false;
    // Union of the subscription filters (normalised); empty = nobody needs advertisements.
    private filters: BleFilter[] = [];
    private readonly devices = new Map<string, CachedDevice>();
    private readonly finders = new Map<string, Set<Finder>>();
    // When noble last reported each of its peripherals (by peripheral id), for forgetNobleDevices().
    private readonly nobleSeen = new Map<string, number>();
    private nobleWarned = false;
    private diag: Map<string, DiagScanDevice> | null = null;
    // The running diagnostic scan: its wait timer and the way to end that wait early (shutdown).
    private diagTimer: ioBroker.Timeout | undefined;
    private diagAbort: ((e: Error) => void) | undefined;

    // Advertisement bundling.
    private pending: WireAdvertisement[] = [];
    private batchTimer: ioBroker.Timeout | undefined;
    // The last `ads` was refused by the IPC channel: the next bundle is dropped.
    private dropNext = false;
    private readonly counters: EngineStats = { adErrors: 0, droppedBatches: 0, droppedAds: 0, scanRestarts: 0 };
    private readonly lastLogAt = new Map<string, number>();

    private lastState: { powerState: string; scanning: boolean } | null = null;

    // Silence watchdog.
    private tickTimer: ioBroker.Timeout | undefined;
    private sawAdvertisement = false;
    // A restart was tried for a running scan without advertisements / for a scan that is wanted but down.
    private runRestarted = false;
    private downRestarted = false;
    private silenceWarned = false;
    private silenceFailed = false;

    public constructor(noble: any, send: Send, options: EngineOptions) {
        this.noble = noble;
        this.sendFn = send;
        this.timers = options.timers;
        this.debug = options.debug;
        this.freshMs = options.peripheralFreshMs ?? PERIPHERAL_FRESH_MS;
        this.forgetMs = options.nobleForgetMs ?? NOBLE_FORGET_MS;
        this.silenceMs = options.silenceMs ?? SCAN_SILENCE_MS;
        this.adBatchMs = options.adBatchMs ?? AD_BATCH_MS;
        this.shutdownWaitMs = options.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS;
        this.log = {
            debug: msg => this.emitLog('debug', msg),
            info: msg => this.emitLog('info', msg),
            warn: msg => this.emitLog('warn', msg),
            error: msg => this.emitLog('error', msg),
        };

        this.scanner = new BleScanner(noble, this.log, this.timers, {
            timing: options.scanTiming,
            onScanFailed: reason => this.fail(`BLE scan cannot be started: ${reason}`),
            onChange: () => this.sendState(),
        });
        this.gatt = new GattProxy(
            {
                log: this.log,
                timers: this.timers,
                findPeripheral: (address, timeoutMs) => this.findPeripheral(address, timeoutMs),
                suspendScan: () => this.scanner.suspend(),
                resumeScan: () => this.scanner.resume(),
                send: (instance, command, message) => {
                    if (command === 'gattNotify' || command === 'gattDisconnected') {
                        this.post({ t: 'push', to: instance, command, message });
                    }
                },
                // Before the answer of the request that caused the change: GattProxy calls this first.
                onChange: () => this.post({ t: 'conns', list: this.gatt.list() }),
                lastRssi: address => this.lastRssi(address),
                onConnectAttempt: address => {
                    this.post({ t: 'link', address });
                },
            },
            options.gattTiming,
        );

        if (typeof noble?.on === 'function') {
            noble.on('stateChange', this.stateListener);
        }
        this.sendState();
        this.tickTimer = this.timers.setTimeout(() => this.tick(), this.freshMs);
    }

    /** Counters of dropped and failed things. */
    public stats(): EngineStats {
        return { ...this.counters };
    }

    /** Answers a message of the adapter process; requests are answered with `res`. */
    public handle(msg: ParentMessage): void {
        if (!msg || typeof msg !== 'object') {
            return;
        }
        if (msg.t === 'req') {
            const id = msg.id;
            this.request(msg.method, msg.owner, msg.payload).then(
                result => {
                    this.post(result === undefined ? { t: 'res', id } : { t: 'res', id, result });
                },
                e => {
                    this.log.debug(`${String(msg.method)} from ${String(msg.owner)} failed: ${errorText(e)}`);
                    this.post({ t: 'res', id, error: toErrorPayload(e) });
                },
            );
        } else if (msg.t === 'shutdown') {
            void this.shutdown();
        }
        // `init` is handled by the worker, which creates this engine.
    }

    public async request(method: RadioMethod, owner: string, payload: unknown): Promise<unknown> {
        if (this.stopped) {
            throw new GatewayError('RADIO_UNAVAILABLE', GATEWAY_STOPPING);
        }
        const p = (payload && typeof payload === 'object' ? payload : {}) as any;
        switch (method) {
            case 'gattConnect':
                return this.gatt.connect(owner, p as GattConnectPayload);
            case 'gattSubscribe':
                return this.gatt.subscribe(owner, p);
            case 'gattUnsubscribe':
                return this.gatt.unsubscribe(owner, p);
            case 'gattWrite':
                return this.gatt.write(owner, p);
            case 'gattRead':
                return this.gatt.read(owner, p);
            case 'gattDescriptors':
                return this.gatt.descriptors(owner, p);
            case 'gattReadDescriptor':
                return this.gatt.readDescriptor(owner, p);
            case 'gattWriteDescriptor':
                return this.gatt.writeDescriptor(owner, p);
            case 'gattDisconnect':
                return this.gatt.disconnect(owner, p.connectionId);
            case 'dropOwner': {
                const result: DropOwnerResult = { closed: await this.gatt.dropOwner(owner) };
                return result;
            }
            case 'setFilters':
                return this.setFilters(p.filters);
            case 'diagScan':
                return this.diagScan(p.ms);
            default:
                throw new GatewayError('INVALID_ARGUMENT', `Unknown method "${String(method)}"`);
        }
    }

    /**
     * Stop everything. The scan stop can take up to twice the operation
     * timeout behind a pending start, so it runs next to the disconnects and
     * this waits for both only for `shutdownWaitMs`.
     */
    public async shutdown(): Promise<void> {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        this.timers.clearTimeout(this.tickTimer);
        this.tickTimer = undefined;
        this.timers.clearTimeout(this.batchTimer);
        this.batchTimer = undefined;
        this.pending = [];
        try {
            this.noble?.removeListener?.('stateChange', this.stateListener);
        } catch {
            // ignore
        }
        for (const set of [...this.finders.values()]) {
            for (const finder of [...set]) {
                finder.abort(new GatewayError('RADIO_UNAVAILABLE', GATEWAY_STOPPING));
            }
        }
        // A running diagnostic scan ends now with an error instead of after its full duration.
        this.timers.clearTimeout(this.diagTimer);
        this.diagTimer = undefined;
        this.diagAbort?.(new GatewayError('RADIO_UNAVAILABLE', GATEWAY_STOPPING));
        this.diagAbort = undefined;
        this.diag = null;
        // stop() clears the wish for a scan at once, so the end of a GATT pause in disconnectAll() cannot restart it.
        const work = Promise.allSettled([this.scanner.stop(), this.gatt.disconnectAll()]);
        let timer: ioBroker.Timeout | undefined;
        const limit = new Promise<void>(resolve => {
            timer = this.timers.setTimeout(resolve, this.shutdownWaitMs);
        });
        await Promise.race([work, limit]);
        this.timers.clearTimeout(timer);
    }

    // ---- messages ---------------------------------------------------------

    private post(msg: WorkerMessage): boolean {
        try {
            return this.sendFn(msg) !== false;
        } catch {
            return false;
        }
    }

    private emitLog(level: LogLevel, msg: string): void {
        if (level === 'debug' && !this.debug) {
            return;
        }
        this.post({ t: 'log', level, msg });
    }

    // Debug line, at most once per LOG_THROTTLE_MS and slot.
    private logThrottled(slot: string, text: () => string): void {
        const now = Date.now();
        if (now - (this.lastLogAt.get(slot) ?? 0) < LOG_THROTTLE_MS) {
            return;
        }
        this.lastLogAt.set(slot, now);
        this.log.debug(text());
    }

    private fail(reason: string): void {
        this.post({ t: 'fail', reason });
    }

    private sendState(): void {
        const powerState = this.scanner.getPowerState();
        const scanning = this.scanner.isScanning();
        if (this.lastState && this.lastState.powerState === powerState && this.lastState.scanning === scanning) {
            return;
        }
        this.lastState = { powerState, scanning };
        this.post({ t: 'state', powerState, scanning });
    }

    // ---- scan -------------------------------------------------------------

    private wantScan(): boolean {
        return this.filters.length > 0 || this.diag !== null || this.finders.size > 0;
    }

    // Bring the scanner in line with what is needed now.
    private syncScan(): Promise<void> {
        if (this.stopped) {
            return Promise.resolve();
        }
        return this.wantScan() ? this.scanner.start(this.advHandler) : this.scanner.stop();
    }

    private syncScanInBackground(): void {
        this.syncScan().catch(e => this.log.debug(`BLE scan update failed: ${errorText(e)}`));
    }

    private async setFilters(raw: unknown): Promise<SetFiltersResult> {
        if (!Array.isArray(raw)) {
            throw new GatewayError('INVALID_ARGUMENT', 'filters must be an array');
        }
        // One invalid filter rejects the whole request; the previous filters stay in force.
        const next = raw.map((f, i) => {
            if (!f || typeof f !== 'object') {
                throw new GatewayError('INVALID_ARGUMENT', `filters[${i}] must be an object`);
            }
            return normalizeFilter(f);
        });
        this.filters = next;
        if (!next.length) {
            this.discardAds();
        }
        await this.syncScan();
        return { scanning: this.scanner.isScanning() };
    }

    private discardAds(): void {
        this.pending = [];
        this.timers.clearTimeout(this.batchTimer);
        this.batchTimer = undefined;
    }

    private async diagScan(rawMs: unknown): Promise<DiagScanDevice[]> {
        if (this.diag) {
            throw new GatewayError('BUSY', 'A diagnostic scan is already running');
        }
        const ms = Number(rawMs);
        if (!Number.isFinite(ms) || ms <= 0) {
            throw new GatewayError('INVALID_ARGUMENT', 'ms must be a positive number');
        }
        // Claim the slot before the first await, so a second request is rejected instead of running in parallel.
        const diag = new Map<string, DiagScanDevice>();
        this.diag = diag;
        let list: DiagScanDevice[];
        try {
            await this.syncScan();
            if (this.stopped) {
                throw new GatewayError('RADIO_UNAVAILABLE', GATEWAY_STOPPING);
            }
            const duration = Math.min(Math.round(ms), MAX_DIAG_MS);
            this.log.info(`Diagnostic scan for ${duration} ms...`);
            // A tracked timer (not timers.delay), so shutdown() can end the wait.
            await new Promise<void>((resolve, reject) => {
                this.diagAbort = reject;
                this.diagTimer = this.timers.setTimeout(resolve, duration);
            });
            this.diagTimer = undefined;
            this.diagAbort = undefined;
            list = [...diag.values()].sort((a, b) => b.rssi - a.rssi);
        } catch (e) {
            this.diagTimer = undefined;
            this.diagAbort = undefined;
            if (this.diag === diag) {
                this.diag = null;
            }
            await this.syncScan().catch(() => undefined);
            throw e;
        }
        this.diag = null;
        // Stops the scan only if no subscriber and no waiting connect needs it.
        await this.syncScan().catch(() => undefined);
        this.log.info(`Diagnostic scan finished: ${list.length} device(s)`);
        return list;
    }

    // ---- advertisements ---------------------------------------------------

    // Called by noble's event emitter through the scanner: nothing may escape from here.
    private onAdvertisement(adv: Advertisement, peripheral: any): void {
        if (this.stopped) {
            return;
        }
        try {
            this.processAdvertisement(adv, peripheral);
        } catch (e) {
            this.counters.adErrors++;
            this.logThrottled(
                'adError',
                () => `Advertisement handling failed (${this.counters.adErrors} so far): ${errorText(e)}`,
            );
        }
    }

    private processAdvertisement(adv: Advertisement, peripheral: any): void {
        this.silenceWarned = false;
        this.sawAdvertisement = true;
        this.runRestarted = false;
        if (peripheral) {
            if (typeof peripheral.id === 'string') {
                this.nobleSeen.set(peripheral.id, Date.now());
            }
            this.devices.set(adv.address, { peripheral, lastSeen: Date.now(), rssi: adv.rssi });
            const waiting = this.finders.get(adv.address);
            if (waiting) {
                for (const finder of [...waiting]) {
                    finder.found(peripheral);
                }
            }
        }
        if (this.diag) {
            const prev = this.diag.get(adv.address);
            if (!prev || (adv.localName && !prev.localName)) {
                this.diag.set(adv.address, {
                    address: adv.address,
                    localName: adv.localName || '',
                    rssi: adv.rssi,
                });
            }
        }
        if (!this.filters.length) {
            return;
        }
        const wire = toWire(adv, Date.now());
        if (!matchesAny(this.filters, wire)) {
            return;
        }
        if (this.pending.length >= MAX_PENDING_ADS) {
            this.counters.droppedAds++;
            return;
        }
        this.pending.push(wire);
        if (this.batchTimer === undefined) {
            this.batchTimer = this.timers.setTimeout(() => this.flushAds(), this.adBatchMs);
        }
    }

    private flushAds(): void {
        this.batchTimer = undefined;
        const ads = this.pending;
        this.pending = [];
        if (this.stopped || !ads.length) {
            return;
        }
        if (this.dropNext) {
            // The channel did not take the last bundle: drop this one rather than buffer without limit.
            this.dropNext = false;
            this.counters.droppedBatches++;
            this.logThrottled(
                'drop',
                () => `IPC channel congested: dropped ${this.counters.droppedBatches} advertisement bundle(s) so far`,
            );
            return;
        }
        if (!this.post({ t: 'ads', ads })) {
            this.dropNext = true;
        }
    }

    // ---- device cache and gattConnect support ------------------------------

    private lastRssi(address: string): { rssi: number; ageMs: number } | undefined {
        const entry = this.devices.get(address);
        return entry ? { rssi: entry.rssi, ageMs: Math.max(0, Date.now() - entry.lastSeen) } : undefined;
    }

    // noble only handles the events of peripherals it still has (checked defensively: it is an internal Map).
    private nobleKnows(peripheral: any): boolean {
        const known = this.noble?._peripherals;
        if (known && typeof known.get === 'function' && typeof peripheral?.id === 'string') {
            return known.get(peripheral.id) === peripheral;
        }
        return true;
    }

    // The noble peripheral for a MAC: from the cache if seen recently, otherwise
    // scan until the device advertises (or the timeout hits).
    private findPeripheral(address: string, timeoutMs: number): Promise<any> {
        const cached = this.devices.get(address);
        if (cached && Date.now() - cached.lastSeen < this.freshMs && this.nobleKnows(cached.peripheral)) {
            return Promise.resolve(cached.peripheral);
        }
        return new Promise((resolve, reject) => {
            let waiting = this.finders.get(address);
            if (!waiting) {
                waiting = new Set();
                this.finders.set(address, waiting);
            }
            const set = waiting;
            const own: { timer?: ioBroker.Timeout; finder?: Finder } = {};
            const done = (): void => {
                this.timers.clearTimeout(own.timer);
                if (own.finder) {
                    set.delete(own.finder);
                }
                if (!set.size && this.finders.get(address) === set) {
                    this.finders.delete(address);
                }
                // Drop the scan again if only this search wanted it.
                this.syncScanInBackground();
            };
            const finder: Finder = {
                found: peripheral => {
                    done();
                    resolve(peripheral);
                },
                abort: e => {
                    done();
                    reject(e);
                },
            };
            own.finder = finder;
            own.timer = this.timers.setTimeout(() => {
                done();
                reject(new GatewayError('DEVICE_NOT_SEEN', `${address} not seen within ${timeoutMs} ms`));
            }, timeoutMs);
            set.add(finder);
            this.syncScan().catch(e => {
                done();
                reject(e instanceof Error ? e : new Error(String(e)));
            });
        });
    }

    // ---- housekeeping ------------------------------------------------------

    private tick(): void {
        this.tickTimer = undefined;
        if (this.stopped) {
            return;
        }
        try {
            // Forget devices not seen for a while (random addresses rotate, so the cache would grow forever).
            const limit = Date.now() - 2 * this.freshMs;
            for (const [address, entry] of this.devices) {
                if (entry.lastSeen < limit) {
                    this.devices.delete(address);
                }
            }
            this.forgetNobleDevices();
        } catch (e) {
            this.log.debug(`Forgetting devices failed: ${errorText(e)}`);
        }
        try {
            this.checkSilence();
        } catch (e) {
            this.log.debug(`Housekeeping failed: ${errorText(e)}`);
        }
        this.tickTimer = this.timers.setTimeout(() => this.tick(), this.freshMs);
    }

    // noble keeps data for every address it ever saw (random addresses rotate), so its tables grow
    // without end. Drop the devices it has not reported for forgetMs and that nothing uses. The
    // tables are noble internals: they are checked first and left alone if they look different.
    private forgetNobleDevices(): void {
        const noble = this.noble;
        const missing: string[] = [];
        const nobleOk =
            noble?._peripherals instanceof Map &&
            noble._discoveredPeripherals instanceof Set &&
            isPlainObject(noble._services) &&
            isPlainObject(noble._characteristics) &&
            isPlainObject(noble._descriptors);
        if (!nobleOk) {
            missing.push('noble tables');
        }
        const bindings = noble?._bindings;
        const bindingsOk =
            !!bindings &&
            isPlainObject(bindings._addresses) &&
            isPlainObject(bindings._addresseTypes) &&
            isPlainObject(bindings._connectable) &&
            isPlainObject(bindings.scannable) &&
            Array.isArray(bindings._connectionQueue);
        if (!bindingsOk) {
            missing.push('bindings tables');
        }
        const gap = bindings?._gap;
        const gapOk = isPlainObject(gap) && isPlainObject(gap._discoveries);
        if (!gapOk) {
            missing.push('gap table');
        }
        if (missing.length && !this.nobleWarned) {
            this.nobleWarned = true;
            this.log.warn(
                `Unknown noble version: devices that were seen once stay in memory (${missing.join(', ')} not as expected)`,
            );
        }
        if (!nobleOk) {
            return;
        }
        const now = Date.now();
        const known: Map<string, any> = noble._peripherals;
        for (const id of this.nobleSeen.keys()) {
            if (!known.has(id)) {
                this.nobleSeen.delete(id);
            }
        }
        for (const id of known.keys()) {
            if (!this.nobleSeen.has(id)) {
                this.nobleSeen.set(id, now);
            }
        }
        const full = bindingsOk && gapOk;
        // A connect that waits for its turn (one at a time, with the scan paused) is in use too,
        // although noble's state of the peripheral still says 'disconnected'.
        const busy = this.gatt.busyAddresses();
        const queued = new Set<string>();
        if (bindingsOk) {
            for (const entry of bindings._connectionQueue) {
                if (entry && typeof entry.id === 'string') {
                    queued.add(entry.id);
                }
            }
            if (typeof bindings._pendingConnectionUuid === 'string') {
                queued.add(bindings._pendingConnectionUuid);
            }
        }
        let forgotten = 0;
        for (const [id, peripheral] of [...known]) {
            const seen = this.nobleSeen.get(id) ?? now;
            if (now - seen < this.forgetMs) {
                continue;
            }
            const address: unknown = peripheral?.address;
            // the gateway keys its own tables with lower-case addresses
            const key = typeof address === 'string' ? address.toLowerCase() : undefined;
            const state = peripheral?.state;
            if (
                state === 'connecting' ||
                state === 'connected' ||
                state === 'disconnecting' ||
                queued.has(id) ||
                (key !== undefined &&
                    (busy.has(key) ||
                        this.finders.has(key) ||
                        now - (this.devices.get(key)?.lastSeen ?? 0) < this.freshMs))
            ) {
                continue;
            }
            known.delete(id);
            noble._discoveredPeripherals.delete(id);
            delete noble._services[id];
            delete noble._characteristics[id];
            delete noble._descriptors[id];
            if (full) {
                delete bindings._addresses[id];
                delete bindings._addresseTypes[id];
                delete bindings._connectable[id];
                delete bindings.scannable[id];
                if (typeof address === 'string') {
                    delete gap._discoveries[address];
                }
            }
            this.nobleSeen.delete(id);
            forgotten++;
        }
        if (forgotten) {
            this.log.debug(`Forgot ${forgotten} devices that noble had not seen for 10 min (${known.size} left)`);
        }
    }

    // The controller can refuse "scan enable" while noble believes it scans, or
    // the stack keeps stopping a scan that is wanted: then nothing arrives for
    // any subscriber. Restart the scan first; if that did not help, report it.
    // Only while the controller is powered on: losing it is the supervisor's
    // business (powerLossMs), not a silent scan.
    private checkSilence(): void {
        if (!this.scanner.isPoweredOn()) {
            this.downRestarted = false;
            return;
        }
        const silent = this.scanner.silentMs();
        if (silent < this.silenceMs) {
            this.downRestarted = false;
            return;
        }
        const seconds = Math.round(silent / 1000);
        if (!this.scanner.isScanning()) {
            // Wanted but not running: no advertisements needed to have come before.
            if (this.downRestarted) {
                this.failSilence(`scan is wanted but not running for ${seconds} s`);
                return;
            }
            this.downRestarted = true;
        } else if (this.runRestarted && this.sawAdvertisement) {
            // Devices were heard before, so the air is not simply empty.
            this.failSilence(`scan delivers no advertisements for ${seconds} s`);
            return;
        } else {
            this.runRestarted = true;
        }
        const msg = `No BLE advertisement for ${seconds} s — restarting the scan`;
        if (this.silenceWarned) {
            this.log.debug(msg);
        } else {
            this.silenceWarned = true;
            this.log.warn(msg);
        }
        this.counters.scanRestarts++;
        this.scanner.restart().catch(e => this.log.debug(`Scan restart failed: ${errorText(e)}`));
    }

    private failSilence(reason: string): void {
        if (!this.silenceFailed) {
            this.silenceFailed = true;
            this.fail(reason);
        }
    }
}
