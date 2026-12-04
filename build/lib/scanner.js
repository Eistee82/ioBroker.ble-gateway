"use strict";
// Generic continuous BLE advertisement scanner — a thin wrapper around
// @stoprocent/noble. Owns nothing battery- or device-specific; it just turns
// the noble `discover` stream into normalised advertisement objects.
//
// noble holds native HCI socket state, so exactly one of these should exist per
// process. Scanning is started lazily by the gateway (only once a subscriber
// exists) and stopped when the last subscriber leaves.
//
// The scanner keeps a *desired* state instead of executing start/stop blindly:
//   scan  ⇔  wanted (start() vs. stop())  &&  not suspended (suspend()/resume())
// Every call queues a reconcile step; the steps run strictly one after another.
// suspend()/resume() exist because noble's connect() stops a running scan and
// never restarts it — the GATT proxy pauses the scan around each connect and
// the scanner brings it back afterwards. If noble stops the scan on its own,
// or the controller comes back after a power loss, the scanner reconciles too.
//
// Robustness: noble can leave start/stop promises pending forever (a known
// problem when the controller refuses a command), so both are bounded by a
// timeout. A failed start resets noble with one stop and is retried after
// growing delays; when the last retry fails the scanner reports once and gives
// up (the owner decides what to do, e.g. restart the radio process). Scan stops
// caused by the stack are only noted and reconciled after a quiet period.
Object.defineProperty(exports, "__esModule", { value: true });
exports.BleScanner = exports.DEFAULT_SCAN_TIMING = void 0;
const errors_1 = require("./errors");
exports.DEFAULT_SCAN_TIMING = {
    opTimeoutMs: 5000,
    retryDelaysMs: [2000, 5000, 10000],
    externalStopDebounceMs: 2000,
};
class BleScanner {
    noble;
    log;
    timers;
    scanning = false;
    wanted = false;
    suspendCount = 0;
    // "BLE scan started" was logged and no stop() followed: later (re)starts are debug only.
    announced = false;
    timing;
    onScanFailed;
    onChange;
    // Failed starts in a row (the retry delays are indexed by it) and the pending timers.
    failedStarts = 0;
    failureReported = false;
    retryTimer;
    debounceTimer;
    // Reconcile steps run strictly one after another, so concurrent callers can
    // neither start noble twice nor leave a scan running.
    ops = Promise.resolve();
    onAdv = null;
    onDiscover = null;
    // For the watchdog: when the current scan started and when the last advertisement came.
    scanStartedAt = 0;
    lastAdvAt = 0;
    // Since when the scan has been down although it is wanted and not suspended (0 = not down).
    downSince = 0;
    // Counts the times the controller left poweredOn; a start that began before one is not trusted.
    powerLosses = 0;
    // The controller was away: noble's bindings still believe in a scan the reset controller no longer runs.
    needsReset = false;
    lastDiscoverErrorAt = 0;
    // Unusable peripherals since the last debug line.
    discoverErrors = 0;
    constructor(noble, log, timers, options = {}) {
        this.noble = noble;
        this.log = log;
        this.timers = timers;
        this.timing = { ...exports.DEFAULT_SCAN_TIMING, ...options.timing };
        this.onScanFailed = options.onScanFailed;
        this.onChange = options.onChange;
        if (typeof noble?.on === 'function') {
            // noble stops the scan by itself before every connect (and on some
            // controller errors) without telling us — bring it back if wanted.
            noble.on('scanStop', () => this.handleExternalScanStop());
            noble.on('stateChange', (s) => {
                if (s !== 'poweredOn') {
                    this.powerLosses++;
                    this.needsReset = true;
                }
                if (s === 'poweredOn') {
                    this.reconcileInBackground();
                }
                else if (this.scanning) {
                    this.markDown();
                    this.setScanning(false);
                    this.detachDiscover();
                }
            });
        }
    }
    getPowerState() {
        return this.noble._state || this.noble.state || 'unknown';
    }
    isPoweredOn() {
        return this.getPowerState() === 'poweredOn';
    }
    isScanning() {
        return this.scanning;
    }
    async waitPoweredOn(timeoutMs = 15000) {
        if (typeof this.noble?.on !== 'function') {
            throw new Error('Bluetooth binding not initialised correctly');
        }
        if (this.isPoweredOn()) {
            return;
        }
        await new Promise((resolve, reject) => {
            let onState = null;
            const safeRemove = () => {
                try {
                    if (typeof this.noble.removeListener === 'function' && onState) {
                        this.noble.removeListener('stateChange', onState);
                    }
                }
                catch {
                    // ignore
                }
            };
            const timer = this.timers.setTimeout(() => {
                safeRemove();
                reject(new Error(`Bluetooth adapter not powered on (state=${this.getPowerState()})`));
            }, timeoutMs);
            onState = (s) => {
                if (s === 'poweredOn') {
                    this.timers.clearTimeout(timer);
                    safeRemove();
                    resolve();
                }
            };
            try {
                this.noble.on('stateChange', onState);
            }
            catch (e) {
                this.timers.clearTimeout(timer);
                reject(e instanceof Error ? e : new Error(String(e)));
            }
        });
    }
    isSuspended() {
        return this.suspendCount > 0;
    }
    /**
     * How long the scan has been silent, in ms, for the watchdog. While
     * scanning: the time since the last advertisement (or the scan start). A
     * controller can refuse "scan enable" while noble still believes it scans —
     * then nothing arrives and only a restart helps. While the scan is wanted
     * and not suspended but not running (the stack keeps stopping it, or it
     * cannot be started): the time it has been down. Otherwise 0.
     */
    silentMs() {
        if (this.scanning) {
            return Date.now() - Math.max(this.scanStartedAt, this.lastAdvAt);
        }
        if (this.wanted && this.suspendCount === 0 && this.downSince > 0) {
            return Date.now() - this.downSince;
        }
        return 0;
    }
    // The scan went down (or could not start) although it is wanted: remember since when.
    markDown() {
        if (this.wanted && this.suspendCount === 0 && this.downSince === 0) {
            this.downSince = Date.now();
        }
    }
    /** Stop and start the running scan again (no-op if it is not running). */
    restart() {
        const step = async () => {
            if (this.scanning) {
                await this.doStop();
            }
            await this.sync();
        };
        const run = this.ops.then(step, step);
        this.ops = run.catch(() => undefined);
        return run;
    }
    /**
     * Want continuous scanning. `allowDuplicates=true` so repeated advertisements
     * from the same device keep flowing — essential for streaming sensors/beacons.
     * Resolves once the scan runs (or stays paused while suspended).
     */
    start(onAdvertisement) {
        this.onAdv = onAdvertisement;
        this.wanted = true;
        return this.reconcile();
    }
    /** No longer want scanning. The HCI socket stays bound but idle. */
    stop() {
        this.wanted = false;
        this.failedStarts = 0;
        this.failureReported = false;
        this.downSince = 0;
        this.clearTimer('retryTimer');
        this.clearTimer('debounceTimer');
        return this.reconcile();
    }
    /** Pause scanning (nestable). Resolves once the scan has actually stopped. */
    suspend() {
        this.suspendCount++;
        this.downSince = 0;
        return this.reconcile();
    }
    /** Undo one suspend(). Scanning resumes when the last suspend is undone and it is still wanted. */
    resume() {
        if (this.suspendCount > 0) {
            this.suspendCount--;
        }
        return this.reconcile();
    }
    reconcile() {
        // Run after the previous step, whether it succeeded or failed.
        const step = () => this.sync();
        const run = this.ops.then(step, step);
        this.ops = run.catch(() => undefined);
        return run;
    }
    async sync() {
        const shouldScan = this.wanted && this.suspendCount === 0;
        if (shouldScan && !this.scanning) {
            await this.doStart();
        }
        else if (!shouldScan && this.scanning) {
            await this.doStop();
        }
        if (!this.wanted && this.announced) {
            this.announced = false;
            this.log.info('BLE scan stopped');
        }
    }
    reconcileInBackground() {
        this.reconcile().catch(e => this.log.debug(`BLE scan reconcile failed: ${e.message}`));
    }
    clearTimer(name) {
        if (this[name] !== undefined) {
            this.timers.clearTimeout(this[name]);
            this[name] = undefined;
        }
    }
    setScanning(value) {
        if (this.scanning === value) {
            return;
        }
        this.scanning = value;
        if (value) {
            this.downSince = 0;
        }
        try {
            this.onChange?.();
        }
        catch (e) {
            this.log.debug(`BLE scan onChange failed: ${e.message}`);
        }
    }
    /** Run a noble call, but give up waiting for it after the operation timeout. */
    withTimeout(work, what) {
        const ms = this.timing.opTimeoutMs;
        return new Promise((resolve, reject) => {
            const timer = this.timers.setTimeout(() => {
                reject(new errors_1.GatewayError('TIMEOUT', `BLE scan ${what} timed out after ${ms} ms`));
            }, ms);
            // A promise that settles after the timeout must not end up unhandled.
            new Promise(res => res(work())).then(() => {
                this.timers.clearTimeout(timer);
                resolve();
            }, e => {
                this.timers.clearTimeout(timer);
                reject(e instanceof Error ? e : new Error(String(e)));
            });
        });
    }
    handleExternalScanStop() {
        const wasScanning = this.scanning;
        if (wasScanning) {
            // Our own doStop() clears the flag before stopping, so this one came from the stack.
            this.markDown();
            this.setScanning(false);
            this.detachDiscover();
            this.log.debug('BLE scan was stopped by the stack');
        }
        if (!this.wanted) {
            // Nothing to restart; arm no timer, so none can outlive stop().
            return;
        }
        // Only note it. Restart after a quiet period; every further stop pushes
        // the restart back, so a stack that keeps stopping is not fought.
        if (wasScanning || this.debounceTimer !== undefined) {
            this.clearTimer('debounceTimer');
            this.debounceTimer = this.timers.setTimeout(() => {
                this.debounceTimer = undefined;
                this.reconcileInBackground();
            }, this.timing.externalStopDebounceMs);
        }
    }
    handleDiscover(p) {
        this.lastAdvAt = Date.now();
        const cb = this.onAdv;
        if (!cb) {
            return;
        }
        const addr = (p.address || '').toLowerCase();
        if (!addr) {
            return;
        }
        const a = p.advertisement || {};
        const serviceData = Array.isArray(a.serviceData)
            ? a.serviceData.map((sd) => ({
                uuid: String(sd.uuid),
                data: Buffer.isBuffer(sd.data) ? sd.data : Buffer.from(sd.data || []),
            }))
            : undefined;
        cb({
            address: addr,
            addressType: p.addressType || 'unknown',
            rssi: typeof p.rssi === 'number' ? p.rssi : 0,
            connectable: typeof p.connectable === 'boolean' ? p.connectable : undefined,
            localName: a.localName || undefined,
            txPowerLevel: typeof a.txPowerLevel === 'number' ? a.txPowerLevel : undefined,
            serviceUuids: Array.isArray(a.serviceUuids) && a.serviceUuids.length ? a.serviceUuids : undefined,
            manufacturerData: Buffer.isBuffer(a.manufacturerData) ? a.manufacturerData : undefined,
            serviceData: serviceData && serviceData.length ? serviceData : undefined,
        }, p);
    }
    // Debug line for a noble peripheral that could not be normalised, at most once a minute.
    logDiscoverError(e) {
        this.discoverErrors++;
        const now = Date.now();
        if (now - this.lastDiscoverErrorAt < 60000) {
            return;
        }
        this.lastDiscoverErrorAt = now;
        const count = this.discoverErrors;
        this.discoverErrors = 0;
        this.log.debug(`Advertisement of an unusable peripheral ignored (${count} since the last note): ${e instanceof Error ? e.message : String(e)}`);
    }
    async doStart() {
        if (!this.isPoweredOn()) {
            // No waiting here: that would block every queued step. The
            // stateChange listener reconciles once the controller is back.
            throw new errors_1.GatewayError('RADIO_UNAVAILABLE', `Bluetooth adapter not powered on (state=${this.getPowerState()})`);
        }
        this.clearTimer('retryTimer');
        if (this.needsReset) {
            // The bindings keep their scan flags over a power loss and would answer a start from them
            // without sending anything; one stop clears them, so the start below reaches the controller.
            this.needsReset = false;
            await this.resetNoble();
        }
        const losses = this.powerLosses;
        this.onDiscover = (p) => {
            // Runs inside noble's event emitter: nothing may escape from here.
            try {
                this.handleDiscover(p);
            }
            catch (e) {
                this.logDiscoverError(e);
            }
        };
        this.noble.on('discover', this.onDiscover);
        try {
            await this.withTimeout(() => this.noble.startScanningAsync([], true), 'start');
        }
        catch (e) {
            this.detachDiscover();
            await this.resetNoble();
            this.handleStartFailure(e instanceof Error ? e : new Error(String(e)));
            throw e;
        }
        if (this.powerLosses !== losses) {
            // The controller went away while the start was under way: whatever it answered is stale.
            // The poweredOn event reconciles again, after a reset.
            this.detachDiscover();
            this.needsReset = true;
            throw new errors_1.GatewayError('RADIO_UNAVAILABLE', 'Bluetooth adapter was lost while the scan started');
        }
        this.failedStarts = 0;
        this.failureReported = false;
        this.scanStartedAt = Date.now();
        this.setScanning(true);
        if (this.announced) {
            // Restart after a pause or a stop by the stack — routine, keep it out of the info log.
            this.log.debug('BLE scan resumed');
        }
        else {
            this.announced = true;
            this.log.info('BLE scan started');
        }
    }
    // After a failed or timed-out start noble may still believe it is scanning
    // (or starting); one stop clears that flag. Errors do not matter here.
    async resetNoble() {
        try {
            await this.withTimeout(() => this.noble.stopScanningAsync(), 'stop');
        }
        catch {
            // ignore
        }
    }
    handleStartFailure(e) {
        if (!this.wanted) {
            return;
        }
        this.markDown();
        const delay = this.timing.retryDelaysMs[this.failedStarts];
        if (delay !== undefined) {
            this.failedStarts++;
            this.log.debug(`BLE scan start failed (${e.message}) — retrying in ${delay} ms`);
            this.clearTimer('retryTimer');
            this.retryTimer = this.timers.setTimeout(() => {
                this.retryTimer = undefined;
                this.reconcileInBackground();
            }, delay);
            return;
        }
        if (!this.failureReported) {
            this.failureReported = true;
            this.log.warn(`BLE scan could not be started: ${e.message}`);
            try {
                this.onScanFailed?.(e.message);
            }
            catch (err) {
                this.log.debug(`BLE scan onScanFailed failed: ${err.message}`);
            }
        }
    }
    detachDiscover() {
        if (this.onDiscover) {
            try {
                if (typeof this.noble.removeListener === 'function') {
                    this.noble.removeListener('discover', this.onDiscover);
                }
            }
            catch {
                // ignore — noble may be in a degraded state
            }
            this.onDiscover = null;
        }
    }
    async doStop() {
        this.detachDiscover();
        // Clear the flag before stopping, so our own scanStop event is not
        // mistaken for an external one.
        this.setScanning(false);
        try {
            await this.withTimeout(() => this.noble.stopScanningAsync(), 'stop');
            if (this.wanted) {
                this.log.debug('BLE scan paused');
            }
        }
        catch (e) {
            this.log.debug(`BLE scan stop failed: ${e.message}`);
        }
    }
}
exports.BleScanner = BleScanner;
//# sourceMappingURL=scanner.js.map