"use strict";
// GATT proxy: lets other adapters use GATT connections (connect, read, write,
// notify) on the controller owned by the gateway, via messages.
//
// Every connection belongs to the instance that opened it ("owner"); only the
// owner may use it, and all its connections are closed when it dies. Connects
// run one at a time, and the gateway pauses the scan for them itself: noble's
// connect() stops a running scan and never restarts it.
//
// The pause covers a whole session, not each connect: it starts before the
// first connect and ends 1.5 s after the last connection closed (or after at
// most 15 s, so long-lived connections do not starve the subscribers). Cheap
// USB controllers (e.g. Realtek RTL8761B) crash and re-enumerate when the scan
// is toggled around every connect while advertisements flood in; one pause
// per session plus a short settle time before connecting is much gentler.
Object.defineProperty(exports, "__esModule", { value: true });
exports.GattProxy = void 0;
const uuid_1 = require("./uuid");
const errors_1 = require("./errors");
const noble_hci_patch_1 = require("./noble-hci-patch");
const DEFAULT_DISCOVER_TIMEOUT_MS = 15000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const SERVICES_TIMEOUT_MS = 10000;
const DISCONNECT_TIMEOUT_MS = 5000;
const ATT_OP_EXECUTE_WRITE_REQ = 0x18;
const DEFAULT_TIMING = { settleMs: 300, releaseDelayMs: 1500, maxHoldMs: 15000, opTimeoutMs: 5000 };
// Connect failures that carry the last known RSSI of the device.
const RSSI_CODES = ['LINK_FAILED', 'TIMEOUT', 'DEVICE_NOT_SEEN'];
function clampMs(value, def, max) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def;
}
/** Requested ATT MTU, or undefined for noble's default (256). */
function requestedMtu(value) {
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    const n = typeof value === 'number' ? Math.floor(value) : typeof value === 'string' ? parseInt(value, 10) : NaN;
    if (!Number.isFinite(n)) {
        throw new errors_1.GatewayError('INVALID_ARGUMENT', `Invalid mtu ${JSON.stringify(value)}`);
    }
    return Math.min(Math.max(n, noble_hci_patch_1.ATT_DEFAULT_MTU), noble_hci_patch_1.ATT_MAX_MTU);
}
/** ATT MTU noble uses for the link of a connected peripheral. */
function linkMtu(peripheral) {
    const n = Number((0, noble_hci_patch_1.getHciGatt)(peripheral)?._mtu ?? peripheral?.mtu);
    return Number.isFinite(n) && n >= noble_hci_patch_1.ATT_DEFAULT_MTU ? n : noble_hci_patch_1.ATT_DEFAULT_MTU;
}
/** Attribute handles of a characteristic (value, CCCD, other descriptors), if noble exposes them. */
function handleRange(gatt, ch) {
    const info = gatt?._characteristics?.[ch?._serviceUuid]?.[ch?.uuid];
    const start = Number(info?.startHandle ?? info?.valueHandle);
    if (!Number.isFinite(start)) {
        return null;
    }
    const end = Number(info?.endHandle);
    return { start, end: Number.isFinite(end) && end >= start ? end : 0xffff };
}
class GattProxy {
    host;
    connections = new Map();
    connectLock = Promise.resolve();
    // Addresses with a connect in flight, so two connects to one device cannot race.
    connecting = new Set();
    counter = 0;
    timing;
    // Raised by dropOwner(): a connect that started before it must not survive it.
    ownerEpoch = new Map();
    // Scan pause for the current GATT session.
    holding = false;
    holdSince = 0;
    releaseTimer;
    constructor(host, timing = {}) {
        this.host = host;
        this.timing = { ...DEFAULT_TIMING, ...timing };
    }
    /** True while the proxy keeps the scan paused. */
    isHoldingScan() {
        return this.holding;
    }
    get size() {
        return this.connections.size;
    }
    hasOwner(owner) {
        for (const c of this.connections.values()) {
            if (c.owner === owner) {
                return true;
            }
        }
        return false;
    }
    list() {
        return [...this.connections.values()].map(c => ({
            connectionId: c.id,
            owner: c.owner,
            address: c.address,
            since: c.since,
        }));
    }
    /** Addresses of open connections and of connects in progress, including those still waiting for their turn. */
    busyAddresses() {
        const busy = new Set(this.connecting);
        for (const c of this.connections.values()) {
            busy.add(c.address);
        }
        return busy;
    }
    async connect(owner, payload) {
        const address = String(payload?.address || '')
            .trim()
            .toLowerCase();
        if (!/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/.test(address)) {
            throw new errors_1.GatewayError('INVALID_ARGUMENT', `Invalid address "${String(payload?.address)}"`);
        }
        const discoverMs = clampMs(payload.discoverTimeoutMs, DEFAULT_DISCOVER_TIMEOUT_MS, 60000);
        const connectMs = clampMs(payload.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS, 60000);
        const mtu = requestedMtu(payload.mtu);
        try {
            return await this.connectChecked(owner, address, discoverMs, connectMs, mtu);
        }
        catch (e) {
            throw this.withRssi(address, (0, errors_1.toGatewayError)(e));
        }
    }
    // The last known RSSI of the device goes into connect failures that may be caused by weak signal.
    withRssi(address, err) {
        if (!RSSI_CODES.includes(err.code) || err.details.rssi !== undefined) {
            return err;
        }
        let known;
        try {
            known = this.host.lastRssi?.(address);
        }
        catch {
            // ignore
        }
        if (!known) {
            return err;
        }
        return new errors_1.GatewayError(err.code, err.message, { ...err.details, rssi: known.rssi, rssiAgeMs: known.ageMs });
    }
    async connectChecked(owner, address, discoverMs, connectMs, mtu) {
        const epoch = this.ownerEpoch.get(owner) ?? 0;
        if (this.connecting.has(address)) {
            throw new errors_1.GatewayError('BUSY', `A connect to ${address} is already in progress`);
        }
        this.connecting.add(address);
        try {
            for (const c of [...this.connections.values()]) {
                if (c.address !== address) {
                    continue;
                }
                if (c.owner !== owner) {
                    throw new errors_1.GatewayError('BUSY', `${address} is already connected by ${c.owner}`);
                }
                // Same owner, stale connection (e.g. a lost disconnect) — replace it.
                this.host.log.debug(`gatt: ${owner} reconnects ${address}, closing ${c.id} first`);
                await this.close(c, true);
            }
            const found = this.host.findPeripheral(address, discoverMs);
            // Not in the cache: the device is searched by scanning, so a pause
            // held for a previous connect must end now.
            const quick = await Promise.race([
                found.then(() => true, () => true),
                this.host.timers.delay(100).then(() => false),
            ]);
            if (!quick) {
                this.releaseScanNow();
            }
            let peripheral;
            try {
                peripheral = await found;
            }
            catch (e) {
                // main.ts rejects with a plain Error when the device was not seen in time
                throw e instanceof Error && !(e instanceof errors_1.GatewayError) && /not seen within \d+ ms$/.test(e.message)
                    ? new errors_1.GatewayError('DEVICE_NOT_SEEN', e.message)
                    : e;
            }
            // One connect at a time, with the scan paused (see the header).
            const run = async () => {
                await this.holdScan();
                try {
                    return await this.doConnect(owner, address, peripheral, connectMs, mtu, epoch);
                }
                finally {
                    this.releaseScanSoon();
                }
            };
            const result = this.connectLock.then(run, run);
            this.connectLock = result.catch(() => undefined);
            return await result;
        }
        finally {
            this.connecting.delete(address);
        }
    }
    async doConnect(owner, address, peripheral, connectMs, mtu, epoch) {
        // The owner may have been dropped while this connect waited in the queue or for the scan pause.
        if ((this.ownerEpoch.get(owner) ?? 0) !== epoch) {
            throw new errors_1.GatewayError('NOT_FOUND', `Connection gatt${this.counter + 1} was closed`);
        }
        if (peripheral.state === 'connected') {
            // No connection of ours uses this address (connect() checked that),
            // yet noble holds a link: the controller reported an earlier
            // connect as failed (e.g. HCI 0x02) and completed it a moment
            // later, and noble adopted it. Use that link — connecting again
            // would only fail with "Peripheral already connected". Its MTU
            // was negotiated already and cannot change.
            this.host.log.debug(`gatt: ${owner} takes over the open link to ${address}`);
        }
        else {
            this.host.log.debug(`gatt: ${owner} connecting ${address}${mtu ? ` (MTU ${mtu})` : ''}...`);
            // Exactly one attempt per request; the caller decides about repeating it.
            this.host.onConnectAttempt?.(address);
            try {
                await this.withTimeout(
                // noble requests the MTU right after the link is up (default 256)
                Promise.resolve(peripheral.connectAsync(mtu ? { mtu } : undefined)), connectMs, `Connect timeout for ${address}`, () => peripheral.cancelConnect?.());
            }
            catch (e) {
                throw (0, errors_1.toGatewayError)(e);
            }
            finally {
                this.host.onConnectAttempt?.(null);
            }
        }
        // The owner died while the link was being set up: nothing may stay assigned to it.
        // connects run one at a time, so this is the id the connection gets
        const id = `gatt${this.counter + 1}`;
        if ((this.ownerEpoch.get(owner) ?? 0) !== epoch) {
            await this.dropLink(peripheral, address);
            throw new errors_1.GatewayError('NOT_FOUND', `Connection ${id} was closed`);
        }
        let discovered;
        try {
            discovered = await this.withTimeout(Promise.resolve(peripheral.discoverAllServicesAndCharacteristicsAsync()), SERVICES_TIMEOUT_MS, `Service discovery timeout for ${address}`);
        }
        catch (e) {
            await this.dropLink(peripheral, address);
            throw e;
        }
        if ((this.ownerEpoch.get(owner) ?? 0) !== epoch) {
            await this.dropLink(peripheral, address);
            throw new errors_1.GatewayError('NOT_FOUND', `Connection ${id} was closed`);
        }
        this.counter++;
        const characteristics = [];
        const chars = new Map();
        for (const ch of discovered?.characteristics || []) {
            const uuid = (0, uuid_1.normalizeUuid)(String(ch.uuid));
            const serviceUuid = (0, uuid_1.normalizeUuid)(String(ch._serviceUuid || ''));
            characteristics.push({
                serviceUuid,
                uuid,
                properties: Array.isArray(ch.properties) ? ch.properties : [],
            });
            chars.set(`${serviceUuid}/${uuid}`, ch);
            if (!chars.has(uuid)) {
                chars.set(uuid, ch);
            }
        }
        // The MTU exchange was queued before the service discovery, so it is done.
        const linkMtuValue = linkMtu(peripheral);
        const conn = {
            id,
            owner,
            address,
            peripheral,
            characteristics,
            chars,
            listeners: new Map(),
            passive: new Set(),
            descriptors: new Map(),
            mtu: linkMtuValue,
            onDisconnect: (reason) => this.handleLinkLoss(conn, reason),
            ops: Promise.resolve(),
            closed: false,
            since: Date.now(),
        };
        peripheral.once('disconnect', conn.onDisconnect);
        this.connections.set(id, conn);
        this.host.onChange();
        this.host.log.debug(`gatt: ${owner} connected ${address} as ${id} (${characteristics.length} characteristics, MTU ${linkMtuValue})`);
        return { connectionId: id, address, characteristics, mtu: linkMtuValue };
    }
    subscribe(owner, p) {
        return this.op(owner, p, async (conn, ch, key) => {
            if (p.passive) {
                // Only listen: some devices notify without a CCCD to write.
                this.addNotifyListener(conn, ch, key);
                conn.passive.add(key);
                return;
            }
            conn.passive.delete(key);
            this.addNotifyListener(conn, ch, key);
            // Writes the CCCD; without one the device answers with an error.
            await this.withTimeout(Promise.resolve(ch.subscribeAsync()), this.timing.opTimeoutMs, `Subscribe timeout on ${key}`);
        });
    }
    unsubscribe(owner, p) {
        return this.op(owner, p, async (conn, ch, key) => {
            const listener = conn.listeners.get(key);
            if (listener) {
                ch.removeListener('data', listener);
                conn.listeners.delete(key);
            }
            if (conn.passive.delete(key)) {
                return; // no CCCD was written
            }
            await this.withTimeout(Promise.resolve(ch.unsubscribeAsync()), this.timing.opTimeoutMs, `Unsubscribe timeout on ${key}`);
        });
    }
    write(owner, p) {
        const hex = String(p?.data ?? '');
        if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) {
            return Promise.reject(new errors_1.GatewayError('INVALID_ARGUMENT', 'data must be a HEX string'));
        }
        const data = Buffer.from(hex, 'hex');
        return this.op(owner, p, async (conn, ch, key) => {
            const max = conn.mtu - 3;
            let timeoutMs = this.timing.opTimeoutMs;
            if (data.length > max) {
                if (p.withoutResponse) {
                    // noble would send it as one oversized packet, which the
                    // controller or the device drops or truncates.
                    throw new errors_1.GatewayError('INVALID_ARGUMENT', `${data.length} bytes do not fit into a write without response on ${key} (MTU ${conn.mtu}: max. ${max} bytes)`);
                }
                // A long write: one prepare-write round trip per part.
                timeoutMs += Math.ceil(data.length / (conn.mtu - 5)) * 200;
            }
            await this.withTimeout(Promise.resolve(ch.writeAsync(data, !!p.withoutResponse)), timeoutMs, `Write timeout on ${key}`);
        });
    }
    read(owner, p) {
        return this.op(owner, p, async (_conn, ch, key) => {
            const data = await this.withTimeout(Promise.resolve(ch.readAsync()), this.timing.opTimeoutMs, `Read timeout on ${key}`);
            return Buffer.isBuffer(data) ? data.toString('hex') : '';
        });
    }
    /** UUIDs of the descriptors of a characteristic. */
    descriptors(owner, p) {
        return this.op(owner, p, async (conn, ch, key) => [...(await this.discoverDescriptors(conn, ch, key)).keys()]);
    }
    readDescriptor(owner, p) {
        return this.op(owner, p, async (conn, ch, key) => {
            const d = await this.findDescriptor(conn, ch, key, p.descriptor);
            const data = await this.withTimeout(Promise.resolve(d.readValueAsync()), this.timing.opTimeoutMs, `Read timeout on descriptor ${(0, uuid_1.normalizeUuid)(p.descriptor)} of ${key}`);
            return Buffer.isBuffer(data) ? data.toString('hex') : '';
        });
    }
    writeDescriptor(owner, p) {
        const hex = String(p?.data ?? '');
        if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) {
            return Promise.reject(new errors_1.GatewayError('INVALID_ARGUMENT', 'data must be a HEX string'));
        }
        return this.op(owner, p, async (conn, ch, key) => {
            const d = await this.findDescriptor(conn, ch, key, p.descriptor);
            await this.withTimeout(Promise.resolve(d.writeValueAsync(Buffer.from(hex, 'hex'))), this.timing.opTimeoutMs, `Write timeout on descriptor ${(0, uuid_1.normalizeUuid)(p.descriptor)} of ${key}`);
        });
    }
    async disconnect(owner, connectionId) {
        const conn = this.getConn(owner, connectionId);
        await this.close(conn, true);
    }
    /** Close every connection of an instance (it died or unsubscribed everything). */
    async dropOwner(owner) {
        // connects of this owner that are still in flight close their link once it is up
        this.ownerEpoch.set(owner, (this.ownerEpoch.get(owner) ?? 0) + 1);
        const mine = [...this.connections.values()].filter(c => c.owner === owner);
        for (const c of mine) {
            await this.close(c, true);
        }
        return mine.length;
    }
    async disconnectAll() {
        await Promise.all([...this.connections.values()].map(c => this.close(c, true)));
        this.releaseScanNow();
    }
    // --- internals ---------------------------------------------------------
    withTimeout(p, ms, msg, onTimeout) {
        const timers = this.host.timers;
        return new Promise((resolve, reject) => {
            const t = timers.setTimeout(() => {
                try {
                    onTimeout?.();
                }
                catch {
                    // ignore
                }
                reject(new errors_1.GatewayError('TIMEOUT', msg));
            }, ms);
            p.then(v => {
                timers.clearTimeout(t);
                resolve(v);
            }, e => {
                timers.clearTimeout(t);
                reject(e instanceof Error ? e : new Error(String(e)));
            });
        });
    }
    // Pause the scan for GATT work, or extend the running pause.
    async holdScan() {
        if (this.releaseTimer) {
            this.host.timers.clearTimeout(this.releaseTimer);
            this.releaseTimer = undefined;
        }
        if (this.holding) {
            return;
        }
        this.holding = true;
        this.holdSince = Date.now();
        await this.host.suspendScan();
        // Let the controller drain queued advertising reports before connecting.
        await this.host.timers.delay(this.timing.settleMs);
    }
    releaseScanNow() {
        if (!this.holding) {
            return;
        }
        if (this.releaseTimer) {
            this.host.timers.clearTimeout(this.releaseTimer);
            this.releaseTimer = undefined;
        }
        this.holding = false;
        void this.host.resumeScan().catch(e => this.host.log.debug(`gatt: resume scan: ${e}`));
    }
    // End the pause once no connection is open any more (after a short delay,
    // so back-to-back connects share one pause), or when it lasted too long.
    releaseScanSoon() {
        if (!this.holding) {
            return;
        }
        if (this.releaseTimer) {
            this.host.timers.clearTimeout(this.releaseTimer);
            this.releaseTimer = undefined;
        }
        const held = Date.now() - this.holdSince;
        const delay = this.connections.size
            ? Math.max(0, this.timing.maxHoldMs - held)
            : Math.max(this.timing.releaseDelayMs, 0);
        this.releaseTimer = this.host.timers.setTimeout(() => {
            this.releaseTimer = undefined;
            this.releaseScanNow();
        }, delay);
    }
    getConn(owner, connectionId) {
        const conn = this.connections.get(String(connectionId || ''));
        if (!conn || conn.closed) {
            throw new errors_1.GatewayError('NOT_FOUND', `Unknown or closed connection "${String(connectionId)}"`);
        }
        if (conn.owner !== owner) {
            throw new errors_1.GatewayError('BUSY', `Connection ${conn.id} belongs to ${conn.owner}`);
        }
        return conn;
    }
    // Forward the notifications of a characteristic to the owner (once per characteristic).
    addNotifyListener(conn, ch, key) {
        if (conn.listeners.has(key)) {
            return;
        }
        const listener = (data, isNotification) => {
            // 'data' also fires for read responses — only forward notifications.
            if (!isNotification || conn.closed) {
                return;
            }
            this.host.send(conn.owner, 'gattNotify', {
                connectionId: conn.id,
                service: (0, uuid_1.normalizeUuid)(String(ch._serviceUuid || '')),
                characteristic: (0, uuid_1.normalizeUuid)(String(ch.uuid)),
                data: Buffer.isBuffer(data) ? data.toString('hex') : '',
            });
        };
        ch.on('data', listener);
        conn.listeners.set(key, listener);
    }
    // Discover the descriptors of a characteristic once per connection.
    async discoverDescriptors(conn, ch, key) {
        let map = conn.descriptors.get(key);
        if (!map) {
            const list = await this.withTimeout(Promise.resolve(ch.discoverDescriptorsAsync()), this.timing.opTimeoutMs, `Descriptor discovery timeout on ${key}`);
            map = new Map();
            for (const d of list || []) {
                map.set((0, uuid_1.normalizeUuid)(String(d.uuid)), d);
            }
            conn.descriptors.set(key, map);
        }
        return map;
    }
    async findDescriptor(conn, ch, key, descriptor) {
        const uuid = (0, uuid_1.normalizeUuid)(String(descriptor || ''));
        if (!uuid) {
            throw new errors_1.GatewayError('INVALID_ARGUMENT', 'descriptor is required');
        }
        const d = (await this.discoverDescriptors(conn, ch, key)).get(uuid);
        if (!d) {
            throw new errors_1.GatewayError('NOT_FOUND', `Descriptor ${uuid} not found on ${key} of ${conn.address}`);
        }
        return d;
    }
    // Run an operation; an ATT error response of the device for this
    // characteristic fails it at once (otherwise noble only lets it time out).
    withAttErrors(conn, ch, key, fn) {
        const gatt = (0, noble_hci_patch_1.getHciGatt)(conn.peripheral);
        if (!gatt) {
            return fn();
        }
        const range = handleRange(gatt, ch);
        return new Promise((resolve, reject) => {
            let settled = false;
            const onAttError = (_address, info) => {
                const ours = !range ||
                    (info.handle >= range.start && info.handle <= range.end) ||
                    // an execute write may name no handle
                    info.requestOpcode === ATT_OP_EXECUTE_WRITE_REQ;
                if (!ours || settled) {
                    return;
                }
                settled = true;
                gatt.removeListener('attError', onAttError);
                reject(new errors_1.GatewayError('ATT_ERROR', `${(0, noble_hci_patch_1.attErrorText)(info.code)} on ${key}`, { attError: info.code }));
            };
            gatt.on('attError', onAttError);
            fn().then(value => {
                if (!settled) {
                    settled = true;
                    gatt.removeListener('attError', onAttError);
                    resolve(value);
                }
            }, (e) => {
                if (!settled) {
                    settled = true;
                    gatt.removeListener('attError', onAttError);
                    reject(e instanceof Error ? e : new Error(String(e)));
                }
            });
        });
    }
    op(owner, p, fn) {
        let conn;
        try {
            conn = this.getConn(owner, p?.connectionId);
        }
        catch (e) {
            return Promise.reject(e instanceof Error ? e : new Error(String(e)));
        }
        const uuid = (0, uuid_1.normalizeUuid)(String(p.characteristic || ''));
        const key = p.service ? `${(0, uuid_1.normalizeUuid)(p.service)}/${uuid}` : uuid;
        const ch = conn.chars.get(key);
        if (!ch) {
            return Promise.reject(new errors_1.GatewayError('NOT_FOUND', `Characteristic ${key} not found on ${conn.address}`));
        }
        const run = () => {
            if (conn.closed) {
                return Promise.reject(new errors_1.GatewayError('NOT_FOUND', `Connection ${conn.id} was closed`));
            }
            return this.withAttErrors(conn, ch, key, () => fn(conn, ch, key)).catch((e) => {
                if (e instanceof errors_1.GatewayError && e.code === 'TIMEOUT') {
                    // After a timeout nothing may be sent on this ATT link any more.
                    this.teardownAfterTimeout(conn);
                }
                throw e;
            });
        };
        const result = conn.ops.then(run, run);
        conn.ops = result.catch(() => undefined);
        return result;
    }
    // The link dropped without the owner asking for it.
    handleLinkLoss(conn, reason) {
        if (conn.closed) {
            return;
        }
        this.cleanup(conn);
        this.releaseScanSoon();
        const text = typeof reason === 'string' || typeof reason === 'number' ? String(reason) : JSON.stringify(reason ?? null);
        this.host.log.debug(`gatt: ${conn.address} (${conn.id}) disconnected: ${text}`);
        this.host.send(conn.owner, 'gattDisconnected', {
            connectionId: conn.id,
            address: conn.address,
            reason: text,
        });
    }
    // An operation timed out: drop the connection, tell the owner once, trigger the link disconnect.
    teardownAfterTimeout(conn) {
        if (conn.closed) {
            return;
        }
        this.cleanup(conn);
        this.host.log.debug(`gatt: ${conn.address} (${conn.id}) closed after an ATT timeout`);
        this.host.send(conn.owner, 'gattDisconnected', {
            connectionId: conn.id,
            address: conn.address,
            reason: 'ATT timeout',
        });
        void this.dropLink(conn.peripheral, conn.address).then(() => this.releaseScanSoon());
    }
    // Disconnect a link, bounded by a timeout; never throws.
    async dropLink(peripheral, address) {
        if (peripheral.state === 'disconnected') {
            // Noble saw the link end: it forgot the connection handle, so a disconnect would address
            // handle 0 of the controller and no event would answer it.
            return;
        }
        await this.withTimeout(Promise.resolve(peripheral.disconnectAsync()), DISCONNECT_TIMEOUT_MS, `Disconnect timeout for ${address}`).catch(e => this.host.log.debug(`gatt: ${e.message}`));
    }
    async close(conn, disconnectLink) {
        if (conn.closed) {
            return;
        }
        this.cleanup(conn);
        if (disconnectLink) {
            await this.dropLink(conn.peripheral, conn.address);
        }
        this.host.log.debug(`gatt: ${conn.owner} closed ${conn.address} (${conn.id})`);
        this.releaseScanSoon();
    }
    cleanup(conn) {
        conn.closed = true;
        try {
            conn.peripheral.removeListener('disconnect', conn.onDisconnect);
        }
        catch {
            // ignore
        }
        for (const [key, listener] of conn.listeners) {
            try {
                conn.chars.get(key)?.removeListener('data', listener);
            }
            catch {
                // ignore
            }
        }
        conn.listeners.clear();
        this.connections.delete(conn.id);
        this.host.onChange();
    }
}
exports.GattProxy = GattProxy;
//# sourceMappingURL=gatt-proxy.js.map