"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const adapter_core_1 = require("@iobroker/adapter-core");
const node_fs_1 = require("node:fs");
const errors_1 = require("./lib/errors");
const hci_info_1 = require("./lib/hci-info");
const advertisement_1 = require("./lib/advertisement");
const subscriptions_1 = require("./lib/subscriptions");
const radio_supervisor_1 = require("./lib/radio-supervisor");
const radio_protocol_1 = require("./lib/radio-protocol");
const used_resources_1 = require("./lib/used-resources");
const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i;
const ALIVE_PREFIX = 'system.adapter.';
const ALIVE_SUFFIX = '.alive';
// The `lastSent` tables of the subscriptions are pruned at this interval.
const PRUNE_INTERVAL_MS = 30000;
const GATT_COMMANDS = new Set([
    'gattConnect',
    'gattSubscribe',
    'gattUnsubscribe',
    'gattWrite',
    'gattRead',
    'gattDescriptors',
    'gattReadDescriptor',
    'gattWriteDescriptor',
    'gattDisconnect',
]);
function readSysFile(path) {
    try {
        return (0, node_fs_1.readFileSync)(path, 'utf8').trim();
    }
    catch {
        return '';
    }
}
async function readHciAdapters(timers) {
    // Primary: HCI ioctl (works regardless of sysfs attribute availability).
    try {
        const infos = await (0, hci_info_1.readHciInfos)(timers);
        if (infos.length) {
            return infos.map(i => ({ id: i.devId, address: i.address.toUpperCase() })).sort((a, b) => a.id - b.id);
        }
    }
    catch {
        // fall through
    }
    // Fallback: sysfs. Older kernels and non-Linux platforms.
    const out = [];
    const sysPath = '/sys/class/bluetooth';
    try {
        if ((0, node_fs_1.existsSync)(sysPath)) {
            for (const name of (0, node_fs_1.readdirSync)(sysPath)) {
                const m = /^hci(\d+)$/.exec(name);
                if (!m) {
                    continue;
                }
                out.push({
                    id: parseInt(m[1], 10),
                    address: readSysFile(`${sysPath}/${name}/address`).toUpperCase(),
                });
            }
        }
    }
    catch {
        // ignore
    }
    out.sort((a, b) => a.id - b.id);
    return out;
}
// Resolve a configured value (MAC string or numeric index) to the current hciX id.
// Returns -1 if a MAC was given but no controller currently exposes it.
async function resolveHciId(timers, value) {
    if (typeof value === 'string' && MAC_RE.test(value.trim())) {
        const wanted = value.trim().toUpperCase();
        // The HCI probe can come back empty on a transient failure (no
        // Command Complete within the timeout); the sysfs fallback then has no
        // MACs on recent kernels. Probe once more before giving up.
        for (let attempt = 0; attempt < 2; attempt++) {
            const adapters = await readHciAdapters(timers);
            const match = adapters.find(a => a.address === wanted);
            if (match) {
                return match.id;
            }
            if (attempt === 0) {
                await timers.delay(300);
            }
        }
        return -1;
    }
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}
async function listHciAdapters(timers) {
    // Primary: query each controller via raw HCI commands (Read_BD_ADDR /
    // Read_Local_Name). Recent Pi kernels no longer expose those attributes in
    // sysfs, so this is the only reliable source for both name and MAC.
    const out = [];
    try {
        const infos = await (0, hci_info_1.readHciInfos)(timers);
        for (const info of infos) {
            const parts = [];
            if (info.name) {
                parts.push(info.name);
            }
            if (info.address) {
                parts.push(info.address);
            }
            const hciName = `hci${info.devId}`;
            const label = parts.length ? `${hciName} — ${parts.join(' · ')}` : hciName;
            out.push({ value: info.address || info.devId, label });
        }
    }
    catch {
        // fall through to sysfs probe
    }
    if (out.length) {
        return out;
    }
    // Fallback: sysfs (older kernels, non-Linux dev environments).
    const sysPath = '/sys/class/bluetooth';
    try {
        if ((0, node_fs_1.existsSync)(sysPath)) {
            for (const name of (0, node_fs_1.readdirSync)(sysPath)) {
                const m = /^hci(\d+)$/.exec(name);
                if (!m) {
                    continue;
                }
                const id = parseInt(m[1], 10);
                const base = `${sysPath}/${name}`;
                const address = readSysFile(`${base}/address`).toUpperCase();
                const product = readSysFile(`${base}/device/product`);
                const manufacturer = readSysFile(`${base}/device/manufacturer`);
                const friendly = product || manufacturer;
                const parts = [];
                if (friendly) {
                    parts.push(friendly);
                }
                if (address) {
                    parts.push(address);
                }
                const label = parts.length ? `${name} — ${parts.join(' · ')}` : name;
                out.push({ value: address || id, label });
            }
        }
    }
    catch {
        // ignore
    }
    return out;
}
const errorText = (e) => (e instanceof Error ? e.message : String(e));
// At most one debug line per this time about ignored late replies.
const IGNORED_REPLY_LOG_MS = 60_000;
class BleGatewayAdapter extends adapter_core_1.Adapter {
    stopping = false;
    registry = new subscriptions_1.SubscriptionRegistry();
    radio;
    // The controller that was announced as used (js-controller 8).
    claimedHci = -1;
    // Late replies that were ignored since the last debug line.
    ignoredReplies = 0;
    lastIgnoredLog = 0;
    lastBadCallbackLog = 0;
    pruneTimer;
    // subscriberIds whose `.alive` foreign state we currently watch
    watchedAlive = new Set();
    // gattConnect requests in flight per owner: their owner stays watched until the last one is over.
    connectsInFlight = new Map();
    // A diagnostic scan (admin "scan" button) is running.
    diagRunning = false;
    // Last values written to info.connection / info.connections.
    shownConnection;
    shownConnections;
    constructor(options = {}) {
        super({
            ...options,
            name: 'ble-gateway',
            unload: cb => this.onUnload(cb),
            message: obj => this.onAdapterMessage(obj),
            stateChange: (id, state) => this.onStateChange(id, state),
            ready: () => this.onReady(),
        });
        this.radio = new radio_supervisor_1.RadioSupervisor({
            // this.log is only set once the adapter has connected — resolve it per call.
            log: {
                info: m => this.log.info(m),
                warn: m => this.log.warn(m),
                error: m => this.log.error(m),
                debug: m => this.log.debug(m),
            },
            timers: this.radioTimers(),
            title: `io.${this.namespace}.radio`,
            resolveHci: value => this.resolveHci(value),
            debug: () => this.log.level === 'debug' || this.log.level === 'silly',
            onAds: ads => {
                for (const ad of ads) {
                    for (const { subscriberId, packet } of this.registry.route(ad)) {
                        // Fire-and-forget push; no callback. The subscriber handles 'blePacket'.
                        this.sendTo(subscriberId, 'blePacket', packet);
                    }
                }
            },
            onPush: (to, command, message) => this.sendTo(to, command, message),
            onChange: () => this.showRadioStates(),
        });
    }
    // The adapter's own timers refuse to start during unload (setTimeout warns and returns nothing),
    // but stopping the radio process needs its kill timer exactly then.
    radioTimers() {
        return {
            setTimeout: (cb, ms) => this.stopping ? setTimeout(cb, ms) : this.setTimeout(cb, ms),
            clearTimeout: timer => this.clearTimeout(timer),
            delay: ms => this.delay(ms),
        };
    }
    async onReady() {
        await this.setStateAsync('info.connection', false, true);
        await this.setStateAsync('info.subscribers', 0, true);
        await this.setStateAsync('info.subscriptions', '[]', true);
        await this.setStateAsync('info.connections', 0, true);
        this.shownConnection = false;
        this.shownConnections = 0;
        if (process.platform !== 'linux') {
            this.log.warn(`BLE scanning requires Linux (BlueZ). Current platform: ${process.platform}. ` +
                `The gateway stays up but cannot open a controller here.`);
        }
        this.pruneTimer = this.setInterval(() => this.registry.prune(Date.now()), PRUNE_INTERVAL_MS);
        // Intentionally do NOT start the radio process here. It starts lazily on the
        // first subscribe, so with no subscribers no Bluetooth port is opened.
        this.log.info('ble-gateway ready — waiting for subscribers (no BLE port opened until first subscribe).');
    }
    onUnload(cb) {
        this.stopping = true;
        if (this.pruneTimer) {
            this.clearInterval(this.pruneTimer);
            this.pruneTimer = undefined;
        }
        const finish = () => {
            try {
                cb();
            }
            catch {
                // ignore
            }
        };
        void this.radio
            .stop()
            .catch(() => undefined)
            .finally(finish);
    }
    onStateChange(id, state) {
        if (this.stopping || !id.startsWith(ALIVE_PREFIX) || !id.endsWith(ALIVE_SUFFIX)) {
            // While unloading, js-controller closes its connections: nothing can be written or dropped any more.
            return;
        }
        const clientId = id.slice(ALIVE_PREFIX.length, id.length - ALIVE_SUFFIX.length);
        // alive removed (null) or turned false → the client is gone.
        if (!state || state.val === false) {
            this.dropClient(clientId).catch(e => this.log.debug(`Dropping ${clientId} failed: ${errorText(e)}`));
        }
    }
    // info.connection: the radio process is ready and the controller is on.
    showRadioStates() {
        if (this.stopping) {
            return;
        }
        const connection = this.radio.isReady();
        if (connection !== this.shownConnection) {
            this.shownConnection = connection;
            void this.setStateAsync('info.connection', connection, true).catch(() => undefined);
        }
        const connections = this.radio.connections().length;
        if (connections !== this.shownConnections) {
            this.shownConnections = connections;
            void this.setStateAsync('info.connections', connections, true).catch(() => undefined);
        }
    }
    // Forget everything an instance had: subscriptions and GATT connections.
    async dropClient(clientId) {
        if (this.registry.hasSubscriber(clientId)) {
            this.log.info(`Subscriber ${clientId} is no longer alive — dropping its subscriptions`);
            await this.removeSubscriptionsFor(clientId);
        }
        const closed = await this.dropOwner(clientId);
        if (closed) {
            this.log.info(`${clientId} is no longer alive — closed its ${closed} GATT connection(s)`);
        }
        await this.maybeUnwatch(clientId);
    }
    // Closes the GATT connections of an owner (also one still being set up); never rejects.
    async dropOwner(owner) {
        try {
            const r = await this.radio.request('dropOwner', owner, {});
            return r?.closed ?? 0;
        }
        catch (e) {
            this.log.debug(`dropOwner ${owner} failed: ${errorText(e)}`);
            return 0;
        }
    }
    // ---- radio process ----------------------------------------------------
    // The controller a configured value (MAC or index) currently has, without announcing it.
    async lookupHci(value) {
        const wanted = value ?? this.config.hciDevice;
        const hci = await resolveHciId(this, wanted);
        if (hci < 0) {
            const adapters = await readHciAdapters(this);
            throw new errors_1.GatewayError('RADIO_UNAVAILABLE', `Configured controller ${String(wanted)} not present. ` +
                `Available: ${adapters.map(a => `hci${a.id}=${a.address || '?'}`).join(', ') || 'none'}`);
        }
        return hci;
    }
    // Called by the supervisor at every start of the radio process, so a MAC is resolved again after a restart.
    async resolveHci(value) {
        const hci = await this.lookupHci(value);
        if (hci !== this.claimedHci) {
            this.claimedHci = hci;
            void (0, used_resources_1.claimBluetoothController)(this, hci);
        }
        return hci;
    }
    // Starts the radio process (if needed); it always uses the configured controller.
    async startRadio() {
        await this.radio.start(this.config.hciDevice);
    }
    // ---- subscriptions ----------------------------------------------------
    async watchAlive(subscriberId) {
        if (this.watchedAlive.has(subscriberId)) {
            return;
        }
        this.watchedAlive.add(subscriberId);
        try {
            await this.subscribeForeignStatesAsync(`${ALIVE_PREFIX}${subscriberId}${ALIVE_SUFFIX}`);
        }
        catch (e) {
            this.log.debug(`watchAlive ${subscriberId}: ${errorText(e)}`);
        }
    }
    // Stop watching an instance once it has neither subscriptions nor GATT connections.
    async maybeUnwatch(clientId) {
        if (!this.registry.hasSubscriber(clientId) &&
            !this.radio.hasOwner(clientId) &&
            !this.connectsInFlight.has(clientId)) {
            await this.unwatchAlive(clientId);
        }
    }
    async unwatchAlive(subscriberId) {
        if (!this.watchedAlive.has(subscriberId)) {
            return;
        }
        this.watchedAlive.delete(subscriberId);
        try {
            await this.unsubscribeForeignStatesAsync(`${ALIVE_PREFIX}${subscriberId}${ALIVE_SUFFIX}`);
        }
        catch {
            // ignore
        }
    }
    // Tells the radio process the filters that are left; failures are only logged.
    async syncFilters() {
        try {
            await this.radio.setFilters(this.registry.filters());
        }
        catch (e) {
            this.log.debug(`Updating the filters of the radio process failed: ${errorText(e)}`);
        }
    }
    async removeSubscriptionsFor(subscriberId) {
        if (this.registry.removeFor(subscriberId)) {
            await this.maybeUnwatch(subscriberId);
            await this.updateInfoStates();
            await this.syncFilters();
        }
    }
    async updateInfoStates() {
        await this.setStateAsync('info.subscribers', this.registry.subscriberCount(), true);
        await this.setStateAsync('info.subscriptions', JSON.stringify(this.registry.list()), true);
    }
    // ---- message router ---------------------------------------------------
    reply(obj, payload) {
        const callback = obj.callback;
        if (!callback) {
            return;
        }
        // js-controller sends a new message (not a reply) for a callback object without a usable id,
        // and the gateway would send an arbitrary command in its own name. Such a request is not answered.
        const id = callback?.id;
        const valid = typeof callback === 'object' &&
            !Array.isArray(callback) &&
            ((typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id !== ''));
        if (!valid) {
            const now = Date.now();
            if (now - this.lastBadCallbackLog >= IGNORED_REPLY_LOG_MS) {
                this.lastBadCallbackLog = now;
                this.log.debug(`Not answering ${String(obj.command)} from ${String(obj.from)}: no valid callback`);
            }
            return;
        }
        // js-controller refuses a sendTo without a command name, and a reply must go out nonetheless.
        const command = typeof obj.command === 'string' && obj.command ? obj.command : 'error';
        this.sendTo(obj.from, command, payload, obj.callback);
    }
    noteIgnoredReply(obj) {
        this.ignoredReplies++;
        const now = Date.now();
        if (now - this.lastIgnoredLog >= IGNORED_REPLY_LOG_MS) {
            this.log.debug(`Ignored ${this.ignoredReplies} late reply message(s), the last one: ${String(obj.command)} from ${String(obj.from)}`);
            this.ignoredReplies = 0;
            this.lastIgnoredLog = now;
        }
    }
    async onAdapterMessage(obj) {
        if (!obj) {
            return;
        }
        if (obj.callback?.ack) {
            // A reply that nobody waits for any more (its sendTo timed out or the sender restarted),
            // never a request. Answering it could start an endless ping-pong with the sender.
            this.noteIgnoredReply(obj);
            return;
        }
        try {
            if (!obj.command) {
                this.reply(obj, (0, errors_1.toErrorPayload)(new errors_1.GatewayError('INVALID_ARGUMENT', 'Unknown command ""')));
                return;
            }
            await this.handleMessage(obj);
        }
        catch (e) {
            // Whatever goes wrong, a caller that waits for a reply gets one.
            this.log.debug(`${obj.command} from ${String(obj.from)} failed unexpectedly: ${errorText(e)}`);
            try {
                this.reply(obj, (0, errors_1.toErrorPayload)(e));
            }
            catch {
                // nothing more to do
            }
        }
    }
    async handleMessage(obj) {
        if (GATT_COMMANDS.has(obj.command)) {
            await this.handleGatt(obj);
            return;
        }
        switch (obj.command) {
            case 'subscribe':
                await this.handleSubscribe(obj);
                break;
            case 'unsubscribe':
                await this.handleUnsubscribe(obj);
                break;
            case 'getStatus':
                this.reply(obj, {
                    controller: this.radio.controllerInfo(),
                    subscribers: this.registry.subscriberCount(),
                    subscriptions: this.registry.list(),
                    connections: this.radio.connections(),
                    radio: this.radio.status(),
                });
                break;
            case 'scan':
                await this.handleDiagnosticScan(obj);
                break;
            case 'listHciAdapters': {
                let adapters = await listHciAdapters(this);
                if (!adapters.length) {
                    adapters = [
                        { value: 0, label: 'hci0' },
                        { value: 1, label: 'hci1' },
                    ];
                }
                // controllers other instances announced (js-controller 8) stay visible, but are marked
                const users = await (0, used_resources_1.bluetoothControllerUsers)(this);
                adapters = adapters.map(a => ({ ...a, label: `${a.label}${(0, used_resources_1.usedBySuffix)(users, a.label)}` }));
                this.reply(obj, adapters);
                break;
            }
            default:
                // A caller that waits for a reply must get one (a typo, a newer API, the default `send`).
                this.reply(obj, (0, errors_1.toErrorPayload)(new errors_1.GatewayError('INVALID_ARGUMENT', `Unknown command "${String(obj.command)}"`)));
        }
    }
    // ---- GATT proxy -------------------------------------------------------
    async handleGatt(obj) {
        const owner = this.ownerFrom(obj);
        if (owner === undefined) {
            return;
        }
        const msg = (obj.message || {});
        const call = (method) => this.radio.request(method, owner, msg);
        try {
            let result = { ok: true };
            switch (obj.command) {
                case 'gattConnect': {
                    await this.startRadio();
                    // Watch first, so a client dying mid-connect is still noticed.
                    this.connectsInFlight.set(owner, (this.connectsInFlight.get(owner) ?? 0) + 1);
                    try {
                        await this.watchAlive(owner);
                        const r = await call('gattConnect');
                        result = { ok: true, ...r };
                    }
                    finally {
                        const left = (this.connectsInFlight.get(owner) ?? 1) - 1;
                        if (left > 0) {
                            this.connectsInFlight.set(owner, left);
                        }
                        else {
                            this.connectsInFlight.delete(owner);
                        }
                        await this.maybeUnwatch(owner);
                    }
                    break;
                }
                case 'gattRead':
                    result = { ok: true, data: await call('gattRead') };
                    break;
                case 'gattDescriptors':
                    result = { ok: true, descriptors: await call('gattDescriptors') };
                    break;
                case 'gattReadDescriptor':
                    result = { ok: true, data: await call('gattReadDescriptor') };
                    break;
                case 'gattDisconnect':
                    await call('gattDisconnect');
                    await this.maybeUnwatch(owner);
                    break;
                default:
                    // gattSubscribe, gattUnsubscribe, gattWrite, gattWriteDescriptor
                    await call(obj.command);
                    break;
            }
            this.reply(obj, result);
        }
        catch (e) {
            // Offline devices are normal for clients — they decide what to log.
            this.log.debug(`${obj.command} from ${owner} failed: ${errorText(e)}`);
            this.reply(obj, (0, errors_1.toErrorPayload)(e));
        }
    }
    // Extract the instance id (e.g. "wattcycle.0") from a message `from` field.
    subscriberIdFrom(from) {
        return from.startsWith(ALIVE_PREFIX) ? from.slice(ALIVE_PREFIX.length) : from;
    }
    // The owner of subscriptions and connections of a message, or undefined (the sender is refused and,
    // if it waits, told so). Nobody may act as the gateway itself or put a wildcard into a state pattern.
    ownerFrom(obj) {
        const from = obj.from;
        const owner = typeof from === 'string' ? this.subscriberIdFrom(from) : '';
        if (owner && owner !== radio_protocol_1.INTERNAL_OWNER && !/[*\s]/.test(owner)) {
            return owner;
        }
        const text = `sender ${String(from)} cannot own subscriptions or connections`;
        this.log.debug(`${String(obj.command)}: ${text}`);
        this.reply(obj, (0, errors_1.toErrorPayload)(new errors_1.GatewayError('INVALID_ARGUMENT', text)));
        return undefined;
    }
    async handleSubscribe(obj) {
        const subscriberId = this.ownerFrom(obj);
        if (subscriberId === undefined) {
            return;
        }
        const msg = obj.message || {};
        if (!msg.subscriptionId) {
            this.reply(obj, (0, errors_1.toErrorPayload)(new errors_1.GatewayError('INVALID_ARGUMENT', 'subscriptionId is required')));
            return;
        }
        let filter;
        try {
            filter = (0, advertisement_1.normalizeFilter)(msg.filter);
        }
        catch (e) {
            // Whatever the validation threw, the caller gets a rejection with a code and nothing is registered.
            const text = e instanceof errors_1.GatewayError ? e.message : 'filter is invalid';
            this.log.debug(`subscribe from ${subscriberId} rejected: ${text}`);
            this.reply(obj, (0, errors_1.toErrorPayload)(new errors_1.GatewayError('INVALID_ARGUMENT', text)));
            return;
        }
        if ((0, advertisement_1.isEmptyFilter)(filter)) {
            this.log.warn(`Subscription ${subscriberId}::${msg.subscriptionId} has an empty filter — receives ALL devices`);
        }
        const minIntervalMs = Math.max(0, parseInt(msg.minIntervalMs, 10) || 0);
        const key = `${subscriberId}::${msg.subscriptionId}`;
        // Subscriptions are declarative: a valid one is always accepted and holds until
        // it is removed or the subscriber dies, also while the radio is not available.
        this.registry.set(subscriberId, msg.subscriptionId, filter, minIntervalMs);
        await this.watchAlive(subscriberId);
        await this.updateInfoStates();
        let scanning = false;
        let reason = '';
        let notReady = true;
        try {
            await this.startRadio();
            scanning = await this.radio.setFilters(this.registry.filters());
            if (!scanning) {
                const status = this.radio.status();
                const power = this.radio.controllerInfo().powerState;
                reason = `radio process ${status.state}, controller ${power}`;
                notReady = status.state !== 'ready' || power !== 'poweredOn';
            }
        }
        catch (e) {
            reason = errorText(e);
        }
        if (!scanning) {
            // A scan that only pauses (GATT connect, debounced restart) is not worth a warning;
            // the engine's silence watchdog covers one that stays down.
            const text = `Subscription ${key} is registered, but the BLE scan is not running yet: ${reason}`;
            if (notReady) {
                this.log.warn(text);
            }
            else {
                this.log.debug(text);
            }
        }
        this.log.info(`Subscribed ${key} (filter: ${JSON.stringify(filter)})`);
        this.reply(obj, { ok: true, controller: this.radio.controllerInfo() });
    }
    async handleUnsubscribe(obj) {
        const subscriberId = this.ownerFrom(obj);
        if (subscriberId === undefined) {
            return;
        }
        const msg = obj.message || {};
        if (msg.subscriptionId) {
            const key = `${subscriberId}::${msg.subscriptionId}`;
            this.registry.delete(subscriberId, msg.subscriptionId);
            await this.maybeUnwatch(subscriberId);
            await this.updateInfoStates();
            await this.syncFilters();
            this.log.info(`Unsubscribed ${key}`);
        }
        else {
            // "Everything of mine" — the client is shutting down, so its GATT
            // connections go too.
            await this.removeSubscriptionsFor(subscriberId);
            const closed = await this.dropOwner(subscriberId);
            await this.maybeUnwatch(subscriberId);
            this.log.info(`Unsubscribed all of ${subscriberId}${closed ? ` and closed ${closed} GATT connection(s)` : ''}`);
        }
        this.reply(obj, { ok: true });
    }
    async handleDiagnosticScan(obj) {
        const msg = obj.message || {};
        // Never longer than the radio process scans (and than a timer takes).
        const ms = Math.min(parseInt(msg.duration, 10) ||
            parseInt(this.config.scanDurationMs, 10) ||
            8000, radio_protocol_1.MAX_DIAG_MS);
        const prefixes = (0, advertisement_1.parsePrefixes)(typeof msg.namePrefixes === 'string' ? msg.namePrefixes : undefined);
        if (this.diagRunning) {
            this.reply(obj, (0, errors_1.toErrorPayload)(new errors_1.GatewayError('BUSY', 'A diagnostic scan is already running')));
            return;
        }
        // Claim the slot before the first await, so a second scan request
        // arriving meanwhile is rejected instead of running in parallel.
        this.diagRunning = true;
        try {
            const wanted = msg.hciDevice !== undefined && msg.hciDevice !== '' ? msg.hciDevice : this.config.hciDevice;
            await this.checkDiagController(wanted);
            await this.startRadio();
            const found = await this.radio.request('diagScan', radio_protocol_1.INTERNAL_OWNER, { ms });
            const list = found.filter(d => (0, advertisement_1.matchesPrefix)(d.localName, prefixes)).sort((a, b) => b.rssi - a.rssi);
            this.reply(obj, list);
        }
        catch (e) {
            this.reply(obj, (0, errors_1.toErrorPayload)(e));
        }
        finally {
            this.diagRunning = false;
        }
    }
    // The radio process cannot change its controller and a diagnostic scan never picks it: a scan on
    // another controller than the configured one needs the setting saved (which restarts the adapter).
    async checkDiagController(wanted) {
        // A requested controller that is not present gives RADIO_UNAVAILABLE with the list of controllers.
        const hci = await this.lookupHci(wanted);
        if (String(wanted) === String(this.config.hciDevice)) {
            return;
        }
        let current = this.radio.hciId();
        if (current < 0) {
            try {
                current = await this.lookupHci(this.config.hciDevice);
            }
            catch {
                current = -1; // the configured controller is not present: any other one is "another"
            }
        }
        if (hci !== current) {
            throw new errors_1.GatewayError('INVALID_ARGUMENT', `Cannot switch to hci${hci} in-process — please restart the adapter to apply the change.`);
        }
    }
}
if (require.main !== module) {
    module.exports = (options) => new BleGatewayAdapter(options);
}
else {
    (() => new BleGatewayAdapter())();
}
//# sourceMappingURL=main.js.map