import { Adapter, type AdapterOptions } from '@iobroker/adapter-core';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { BleFilter, BleGatewayAdapterConfig, SubscribePayload, UnsubscribePayload } from './types';
import { GatewayError, toErrorPayload } from './lib/errors';
import { readHciInfos } from './lib/hci-info';
import type { AdapterTimers } from './lib/timers';
import { isEmptyFilter, matchesPrefix, normalizeFilter, parsePrefixes } from './lib/advertisement';
import { SubscriptionRegistry } from './lib/subscriptions';
import { RadioSupervisor } from './lib/radio-supervisor';
import { INTERNAL_OWNER, MAX_DIAG_MS, type DiagScanDevice, type RadioMethod } from './lib/radio-protocol';
import { bluetoothControllerUsers, claimBluetoothController, usedBySuffix } from './lib/used-resources';

interface HciAdapterInfo {
    value: number | string;
    label: string;
}

interface HciAdapterEntry {
    id: number;
    address: string;
}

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

function readSysFile(path: string): string {
    try {
        return readFileSync(path, 'utf8').trim();
    } catch {
        return '';
    }
}

async function readHciAdapters(timers: AdapterTimers): Promise<HciAdapterEntry[]> {
    // Primary: HCI ioctl (works regardless of sysfs attribute availability).
    try {
        const infos = await readHciInfos(timers);
        if (infos.length) {
            return infos.map(i => ({ id: i.devId, address: i.address.toUpperCase() })).sort((a, b) => a.id - b.id);
        }
    } catch {
        // fall through
    }
    // Fallback: sysfs. Older kernels and non-Linux platforms.
    const out: HciAdapterEntry[] = [];
    const sysPath = '/sys/class/bluetooth';
    try {
        if (existsSync(sysPath)) {
            for (const name of readdirSync(sysPath)) {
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
    } catch {
        // ignore
    }
    out.sort((a, b) => a.id - b.id);
    return out;
}

// Resolve a configured value (MAC string or numeric index) to the current hciX id.
// Returns -1 if a MAC was given but no controller currently exposes it.
async function resolveHciId(timers: AdapterTimers, value: number | string | undefined): Promise<number> {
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
    const n = parseInt(value as string, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function listHciAdapters(timers: AdapterTimers): Promise<HciAdapterInfo[]> {
    // Primary: query each controller via raw HCI commands (Read_BD_ADDR /
    // Read_Local_Name). Recent Pi kernels no longer expose those attributes in
    // sysfs, so this is the only reliable source for both name and MAC.
    const out: HciAdapterInfo[] = [];
    try {
        const infos = await readHciInfos(timers);
        for (const info of infos) {
            const parts: string[] = [];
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
    } catch {
        // fall through to sysfs probe
    }
    if (out.length) {
        return out;
    }

    // Fallback: sysfs (older kernels, non-Linux dev environments).
    const sysPath = '/sys/class/bluetooth';
    try {
        if (existsSync(sysPath)) {
            for (const name of readdirSync(sysPath)) {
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
                const parts: string[] = [];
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
    } catch {
        // ignore
    }
    return out;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// At most one debug line per this time about ignored late replies.
const IGNORED_REPLY_LOG_MS = 60_000;

class BleGatewayAdapter extends Adapter {
    declare public config: BleGatewayAdapterConfig;

    private stopping = false;
    private readonly registry = new SubscriptionRegistry();
    private readonly radio: RadioSupervisor;
    // The controller that was announced as used (js-controller 8).
    private claimedHci = -1;
    // Late replies that were ignored since the last debug line.
    private ignoredReplies = 0;
    private lastIgnoredLog = 0;
    private lastBadCallbackLog = 0;
    private pruneTimer: ioBroker.Interval | undefined;
    // subscriberIds whose `.alive` foreign state we currently watch
    private readonly watchedAlive = new Set<string>();
    // gattConnect requests in flight per owner: their owner stays watched until the last one is over.
    private readonly connectsInFlight = new Map<string, number>();
    // A diagnostic scan (admin "scan" button) is running.
    private diagRunning = false;
    // Last values written to info.connection / info.connections.
    private shownConnection: boolean | undefined;
    private shownConnections: number | undefined;

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({
            ...options,
            name: 'ble-gateway',
            unload: cb => this.onUnload(cb),
            message: obj => this.onAdapterMessage(obj),
            stateChange: (id, state) => this.onStateChange(id, state),
            ready: () => this.onReady(),
        });
        this.radio = new RadioSupervisor({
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
    private radioTimers(): AdapterTimers {
        return {
            setTimeout: (cb, ms) =>
                this.stopping ? (setTimeout(cb, ms) as unknown as ioBroker.Timeout) : this.setTimeout(cb, ms),
            clearTimeout: timer => this.clearTimeout(timer),
            delay: ms => this.delay(ms),
        };
    }

    private async onReady(): Promise<void> {
        await this.setStateAsync('info.connection', false, true);
        await this.setStateAsync('info.subscribers', 0, true);
        await this.setStateAsync('info.subscriptions', '[]', true);
        await this.setStateAsync('info.connections', 0, true);
        this.shownConnection = false;
        this.shownConnections = 0;

        if (process.platform !== 'linux') {
            this.log.warn(
                `BLE scanning requires Linux (BlueZ). Current platform: ${process.platform}. ` +
                    `The gateway stays up but cannot open a controller here.`,
            );
        }
        this.pruneTimer = this.setInterval(() => this.registry.prune(Date.now()), PRUNE_INTERVAL_MS);
        // Intentionally do NOT start the radio process here. It starts lazily on the
        // first subscribe, so with no subscribers no Bluetooth port is opened.
        this.log.info('ble-gateway ready — waiting for subscribers (no BLE port opened until first subscribe).');
    }

    private onUnload(cb: () => void): void {
        this.stopping = true;
        if (this.pruneTimer) {
            this.clearInterval(this.pruneTimer);
            this.pruneTimer = undefined;
        }
        const finish = (): void => {
            try {
                cb();
            } catch {
                // ignore
            }
        };
        void this.radio
            .stop()
            .catch(() => undefined)
            .finally(finish);
    }

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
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
    private showRadioStates(): void {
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
    private async dropClient(clientId: string): Promise<void> {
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
    private async dropOwner(owner: string): Promise<number> {
        try {
            const r = await this.radio.request<{ closed?: number } | undefined>('dropOwner', owner, {});
            return r?.closed ?? 0;
        } catch (e) {
            this.log.debug(`dropOwner ${owner} failed: ${errorText(e)}`);
            return 0;
        }
    }

    // ---- radio process ----------------------------------------------------

    // The controller a configured value (MAC or index) currently has, without announcing it.
    private async lookupHci(value: number | string | undefined): Promise<number> {
        const wanted = value ?? this.config.hciDevice;
        const hci = await resolveHciId(this, wanted);
        if (hci < 0) {
            const adapters = await readHciAdapters(this);
            throw new GatewayError(
                'RADIO_UNAVAILABLE',
                `Configured controller ${String(wanted)} not present. ` +
                    `Available: ${adapters.map(a => `hci${a.id}=${a.address || '?'}`).join(', ') || 'none'}`,
            );
        }
        return hci;
    }

    // Called by the supervisor at every start of the radio process, so a MAC is resolved again after a restart.
    private async resolveHci(value: number | string | undefined): Promise<number> {
        const hci = await this.lookupHci(value);
        if (hci !== this.claimedHci) {
            this.claimedHci = hci;
            void claimBluetoothController(this, hci);
        }
        return hci;
    }

    // Starts the radio process (if needed); it always uses the configured controller.
    private async startRadio(): Promise<void> {
        await this.radio.start(this.config.hciDevice);
    }

    // ---- subscriptions ----------------------------------------------------

    private async watchAlive(subscriberId: string): Promise<void> {
        if (this.watchedAlive.has(subscriberId)) {
            return;
        }
        this.watchedAlive.add(subscriberId);
        try {
            await this.subscribeForeignStatesAsync(`${ALIVE_PREFIX}${subscriberId}${ALIVE_SUFFIX}`);
        } catch (e) {
            this.log.debug(`watchAlive ${subscriberId}: ${errorText(e)}`);
        }
    }

    // Stop watching an instance once it has neither subscriptions nor GATT connections.
    private async maybeUnwatch(clientId: string): Promise<void> {
        if (
            !this.registry.hasSubscriber(clientId) &&
            !this.radio.hasOwner(clientId) &&
            !this.connectsInFlight.has(clientId)
        ) {
            await this.unwatchAlive(clientId);
        }
    }

    private async unwatchAlive(subscriberId: string): Promise<void> {
        if (!this.watchedAlive.has(subscriberId)) {
            return;
        }
        this.watchedAlive.delete(subscriberId);
        try {
            await this.unsubscribeForeignStatesAsync(`${ALIVE_PREFIX}${subscriberId}${ALIVE_SUFFIX}`);
        } catch {
            // ignore
        }
    }

    // Tells the radio process the filters that are left; failures are only logged.
    private async syncFilters(): Promise<void> {
        try {
            await this.radio.setFilters(this.registry.filters());
        } catch (e) {
            this.log.debug(`Updating the filters of the radio process failed: ${errorText(e)}`);
        }
    }

    private async removeSubscriptionsFor(subscriberId: string): Promise<void> {
        if (this.registry.removeFor(subscriberId)) {
            await this.maybeUnwatch(subscriberId);
            await this.updateInfoStates();
            await this.syncFilters();
        }
    }

    private async updateInfoStates(): Promise<void> {
        await this.setStateAsync('info.subscribers', this.registry.subscriberCount(), true);
        await this.setStateAsync('info.subscriptions', JSON.stringify(this.registry.list()), true);
    }

    // ---- message router ---------------------------------------------------

    private reply(obj: ioBroker.Message, payload: unknown): void {
        const callback: unknown = obj.callback;
        if (!callback) {
            return;
        }
        // js-controller sends a new message (not a reply) for a callback object without a usable id,
        // and the gateway would send an arbitrary command in its own name. Such a request is not answered.
        const id = (callback as { id?: unknown } | null)?.id;
        const valid =
            typeof callback === 'object' &&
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

    private noteIgnoredReply(obj: ioBroker.Message): void {
        this.ignoredReplies++;
        const now = Date.now();
        if (now - this.lastIgnoredLog >= IGNORED_REPLY_LOG_MS) {
            this.log.debug(
                `Ignored ${this.ignoredReplies} late reply message(s), the last one: ${String(obj.command)} from ${String(obj.from)}`,
            );
            this.ignoredReplies = 0;
            this.lastIgnoredLog = now;
        }
    }

    private async onAdapterMessage(obj: ioBroker.Message): Promise<void> {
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
                this.reply(obj, toErrorPayload(new GatewayError('INVALID_ARGUMENT', 'Unknown command ""')));
                return;
            }
            await this.handleMessage(obj);
        } catch (e) {
            // Whatever goes wrong, a caller that waits for a reply gets one.
            this.log.debug(`${obj.command} from ${String(obj.from)} failed unexpectedly: ${errorText(e)}`);
            try {
                this.reply(obj, toErrorPayload(e));
            } catch {
                // nothing more to do
            }
        }
    }

    private async handleMessage(obj: ioBroker.Message): Promise<void> {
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
                const users = await bluetoothControllerUsers(this);
                adapters = adapters.map(a => ({ ...a, label: `${a.label}${usedBySuffix(users, a.label)}` }));
                this.reply(obj, adapters);
                break;
            }
            default:
                // A caller that waits for a reply must get one (a typo, a newer API, the default `send`).
                this.reply(
                    obj,
                    toErrorPayload(new GatewayError('INVALID_ARGUMENT', `Unknown command "${String(obj.command)}"`)),
                );
        }
    }

    // ---- GATT proxy -------------------------------------------------------

    private async handleGatt(obj: ioBroker.Message): Promise<void> {
        const owner = this.ownerFrom(obj);
        if (owner === undefined) {
            return;
        }
        const msg = (obj.message || {}) as Record<string, unknown>;
        const call = <T>(method: RadioMethod): Promise<T> => this.radio.request<T>(method, owner, msg);
        try {
            let result: Record<string, unknown> = { ok: true };
            switch (obj.command) {
                case 'gattConnect': {
                    await this.startRadio();
                    // Watch first, so a client dying mid-connect is still noticed.
                    this.connectsInFlight.set(owner, (this.connectsInFlight.get(owner) ?? 0) + 1);
                    try {
                        await this.watchAlive(owner);
                        const r = await call<Record<string, unknown>>('gattConnect');
                        result = { ok: true, ...r };
                    } finally {
                        const left = (this.connectsInFlight.get(owner) ?? 1) - 1;
                        if (left > 0) {
                            this.connectsInFlight.set(owner, left);
                        } else {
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
                    await call(obj.command as RadioMethod);
                    break;
            }
            this.reply(obj, result);
        } catch (e) {
            // Offline devices are normal for clients — they decide what to log.
            this.log.debug(`${obj.command} from ${owner} failed: ${errorText(e)}`);
            this.reply(obj, toErrorPayload(e));
        }
    }

    // Extract the instance id (e.g. "wattcycle.0") from a message `from` field.
    private subscriberIdFrom(from: string): string {
        return from.startsWith(ALIVE_PREFIX) ? from.slice(ALIVE_PREFIX.length) : from;
    }

    // The owner of subscriptions and connections of a message, or undefined (the sender is refused and,
    // if it waits, told so). Nobody may act as the gateway itself or put a wildcard into a state pattern.
    private ownerFrom(obj: ioBroker.Message): string | undefined {
        const from: unknown = obj.from;
        const owner = typeof from === 'string' ? this.subscriberIdFrom(from) : '';
        if (owner && owner !== INTERNAL_OWNER && !/[*\s]/.test(owner)) {
            return owner;
        }
        const text = `sender ${String(from)} cannot own subscriptions or connections`;
        this.log.debug(`${String(obj.command)}: ${text}`);
        this.reply(obj, toErrorPayload(new GatewayError('INVALID_ARGUMENT', text)));
        return undefined;
    }

    private async handleSubscribe(obj: ioBroker.Message): Promise<void> {
        const subscriberId = this.ownerFrom(obj);
        if (subscriberId === undefined) {
            return;
        }
        const msg = (obj.message as SubscribePayload) || ({} as SubscribePayload);
        if (!msg.subscriptionId) {
            this.reply(obj, toErrorPayload(new GatewayError('INVALID_ARGUMENT', 'subscriptionId is required')));
            return;
        }
        let filter: BleFilter;
        try {
            filter = normalizeFilter(msg.filter);
        } catch (e) {
            // Whatever the validation threw, the caller gets a rejection with a code and nothing is registered.
            const text = e instanceof GatewayError ? e.message : 'filter is invalid';
            this.log.debug(`subscribe from ${subscriberId} rejected: ${text}`);
            this.reply(obj, toErrorPayload(new GatewayError('INVALID_ARGUMENT', text)));
            return;
        }
        if (isEmptyFilter(filter)) {
            this.log.warn(
                `Subscription ${subscriberId}::${msg.subscriptionId} has an empty filter — receives ALL devices`,
            );
        }

        const minIntervalMs = Math.max(0, parseInt(msg.minIntervalMs as unknown as string, 10) || 0);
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
        } catch (e) {
            reason = errorText(e);
        }
        if (!scanning) {
            // A scan that only pauses (GATT connect, debounced restart) is not worth a warning;
            // the engine's silence watchdog covers one that stays down.
            const text = `Subscription ${key} is registered, but the BLE scan is not running yet: ${reason}`;
            if (notReady) {
                this.log.warn(text);
            } else {
                this.log.debug(text);
            }
        }
        this.log.info(`Subscribed ${key} (filter: ${JSON.stringify(filter)})`);
        this.reply(obj, { ok: true, controller: this.radio.controllerInfo() });
    }

    private async handleUnsubscribe(obj: ioBroker.Message): Promise<void> {
        const subscriberId = this.ownerFrom(obj);
        if (subscriberId === undefined) {
            return;
        }
        const msg = (obj.message as UnsubscribePayload) || {};
        if (msg.subscriptionId) {
            const key = `${subscriberId}::${msg.subscriptionId}`;
            this.registry.delete(subscriberId, msg.subscriptionId);
            await this.maybeUnwatch(subscriberId);
            await this.updateInfoStates();
            await this.syncFilters();
            this.log.info(`Unsubscribed ${key}`);
        } else {
            // "Everything of mine" — the client is shutting down, so its GATT
            // connections go too.
            await this.removeSubscriptionsFor(subscriberId);
            const closed = await this.dropOwner(subscriberId);
            await this.maybeUnwatch(subscriberId);
            this.log.info(
                `Unsubscribed all of ${subscriberId}${closed ? ` and closed ${closed} GATT connection(s)` : ''}`,
            );
        }
        this.reply(obj, { ok: true });
    }

    private async handleDiagnosticScan(obj: ioBroker.Message): Promise<void> {
        const msg = (obj.message as { duration?: number; hciDevice?: number | string; namePrefixes?: string }) || {};
        // Never longer than the radio process scans (and than a timer takes).
        const ms = Math.min(
            parseInt(msg.duration as unknown as string, 10) ||
                parseInt(this.config.scanDurationMs as string, 10) ||
                8000,
            MAX_DIAG_MS,
        );
        const prefixes = parsePrefixes(typeof msg.namePrefixes === 'string' ? msg.namePrefixes : undefined);

        if (this.diagRunning) {
            this.reply(obj, toErrorPayload(new GatewayError('BUSY', 'A diagnostic scan is already running')));
            return;
        }

        // Claim the slot before the first await, so a second scan request
        // arriving meanwhile is rejected instead of running in parallel.
        this.diagRunning = true;
        try {
            const wanted = msg.hciDevice !== undefined && msg.hciDevice !== '' ? msg.hciDevice : this.config.hciDevice;
            await this.checkDiagController(wanted);
            await this.startRadio();
            const found = await this.radio.request<DiagScanDevice[]>('diagScan', INTERNAL_OWNER, { ms });
            const list = found.filter(d => matchesPrefix(d.localName, prefixes)).sort((a, b) => b.rssi - a.rssi);
            this.reply(obj, list);
        } catch (e) {
            this.reply(obj, toErrorPayload(e));
        } finally {
            this.diagRunning = false;
        }
    }

    // The radio process cannot change its controller and a diagnostic scan never picks it: a scan on
    // another controller than the configured one needs the setting saved (which restarts the adapter).
    private async checkDiagController(wanted: number | string): Promise<void> {
        // A requested controller that is not present gives RADIO_UNAVAILABLE with the list of controllers.
        const hci = await this.lookupHci(wanted);
        if (String(wanted) === String(this.config.hciDevice)) {
            return;
        }
        let current = this.radio.hciId();
        if (current < 0) {
            try {
                current = await this.lookupHci(this.config.hciDevice);
            } catch {
                current = -1; // the configured controller is not present: any other one is "another"
            }
        }
        if (hci !== current) {
            throw new GatewayError(
                'INVALID_ARGUMENT',
                `Cannot switch to hci${hci} in-process — please restart the adapter to apply the change.`,
            );
        }
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<AdapterOptions> | undefined) => new BleGatewayAdapter(options);
} else {
    (() => new BleGatewayAdapter())();
}
