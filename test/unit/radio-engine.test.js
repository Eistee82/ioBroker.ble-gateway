// RadioEngine against the fake noble.
const { expect } = require('chai');
const { RadioEngine } = require('../../build/lib/radio-engine');
const protocol = require('../../build/lib/radio-protocol');
const { FakeNoble } = require('../helpers/fake-noble');

const OWNER = 'h.0';
const DEV1 = 'aa:bb:cc:dd:ee:01';
const DEV2 = 'aa:bb:cc:dd:ee:02';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise(() => undefined);

const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: t => clearTimeout(t),
    delay: ms => sleep(ms),
};

const OPTIONS = {
    debug: true,
    adBatchMs: 30,
    peripheralFreshMs: 30,
    silenceMs: 60000, // the silence tests shorten it
    scanTiming: { opTimeoutMs: 50, retryDelaysMs: [20, 20, 20], externalStopDebounceMs: 20 },
    gattTiming: { settleMs: 0, releaseDelayMs: 0, opTimeoutMs: 50 },
};

async function waitFor(cond, timeoutMs = 1000, what = 'condition') {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const value = cond();
        if (value) {
            return value;
        }
        if (Date.now() > end) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await sleep(5);
    }
}

describe('radio protocol', () => {
    it('has the documented constants', () => {
        expect(protocol.HEARTBEAT_INTERVAL_MS).to.equal(1000);
        expect(protocol.HEARTBEAT_TIMEOUT_MS).to.equal(10000);
        expect(protocol.AD_BATCH_MS).to.equal(100);
        expect(protocol.RESTART_BACKOFF_MS).to.deep.equal([1000, 2000, 5000, 10000, 30000, 60000]);
        expect(protocol.STABLE_RUN_MS).to.equal(300000);
        expect(protocol.READY_WAIT_MS).to.equal(15000);
        expect(protocol.POWER_LOSS_RESTART_MS).to.equal(15000);
        expect(protocol.UNLOAD_KILL_MS).to.equal(3000);
        expect(protocol.WORKER_MAX_OLD_SPACE_MB).to.equal(128);
        expect(protocol.PERIPHERAL_FRESH_MS).to.equal(30000);
        expect(protocol.NOBLE_FORGET_MS).to.equal(600000);
        expect(protocol.SCAN_SILENCE_MS).to.equal(60000);
    });
});

describe('RadioEngine', () => {
    const engines = [];
    afterEach(async () => {
        for (const e of engines.splice(0)) {
            await e.shutdown();
        }
    });

    function setup(extra = {}) {
        const noble = new FakeNoble();
        const sent = [];
        const ctx = {
            noble,
            sent,
            // what `send` answers; false = the IPC channel is congested
            sendResult: () => true,
            nextId: 1,
        };
        const engine = new RadioEngine(
            noble,
            msg => {
                sent.push(msg);
                return ctx.sendResult(msg);
            },
            { timers, ...OPTIONS, ...extra },
        );
        engines.push(engine);
        ctx.engine = engine;
        // Sends a request the way the supervisor does and waits for its answer.
        ctx.call = async (method, owner, payload) => {
            const id = ctx.nextId++;
            engine.handle({ t: 'req', id, method, owner, payload });
            return waitFor(() => sent.find(m => m.t === 'res' && m.id === id), 2000, `answer to ${method}`);
        };
        ctx.of = type => sent.filter(m => m.t === type);
        return ctx;
    }

    it('forwards only advertisements matching the filter union, batched', async () => {
        const { noble, call, of } = setup();
        const res = await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
        expect(res.result).to.deep.equal({ scanning: true });
        noble.advertise({ address: DEV1 });
        noble.advertise({ address: DEV2 });
        noble.advertise({ address: DEV1 });
        await sleep(80);
        const bundles = of('ads');
        expect(bundles).to.have.length(1);
        expect(bundles[0].ads).to.have.length(2);
        expect(bundles[0].ads.map(a => a.address)).to.deep.equal([DEV1, DEV1]);
    });

    it('no filters: no scan and no forwarding', async () => {
        const { noble, call, of } = setup();
        const res = await call('setFilters', OWNER, { filters: [] });
        expect(res.result).to.deep.equal({ scanning: false });
        expect(noble.startCalls).to.equal(0);
        noble.advertise({ address: DEV1 });
        await sleep(80);
        expect(of('ads')).to.deep.equal([]);
    });

    it('drops ad batches while the IPC channel is congested', async () => {
        const ctx = setup();
        await ctx.call('setFilters', OWNER, { filters: [{}] });
        // the first bundle is refused by the channel
        ctx.sendResult = msg => msg.t !== 'ads' || ctx.of('ads').length > 1;
        ctx.noble.advertise({ address: DEV1, localName: 'one' });
        await waitFor(() => ctx.of('ads').length === 1, 500, 'first bundle');
        ctx.noble.advertise({ address: DEV1, localName: 'two' });
        await sleep(100);
        expect(ctx.of('ads')).to.have.length(1); // the second bundle was dropped
        ctx.noble.advertise({ address: DEV2 });
        await waitFor(() => ctx.of('ads').length === 2, 500, 'third bundle');
        expect(ctx.of('ads')[1].ads.map(a => a.address)).to.deep.equal([DEV2]);
        expect(ctx.engine.stats().droppedBatches).to.equal(1);
    });

    it('gattConnect to a device that never advertises → DEVICE_NOT_SEEN', async () => {
        const { call, noble } = setup();
        const res = await call('gattConnect', OWNER, { address: 'aa:bb:cc:dd:ee:09', discoverTimeoutMs: 50 });
        expect(res.error).to.deep.equal({ error: 'aa:bb:cc:dd:ee:09 not seen within 50 ms', code: 'DEVICE_NOT_SEEN' });
        // the scan that was started for the search is dropped again
        await waitFor(() => noble.stopCalls >= 1, 500, 'scan stop');
    });

    it('connect failure carries hciStatus and RSSI, one attempt', async () => {
        const { noble, call, of } = setup({ peripheralFreshMs: 2000 });
        await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
        const p = noble.advertise({ address: DEV1, rssi: -84 });
        p.connectAsync = async () => {
            p.connectCalls++;
            throw new Error('Connection Failed to be Established (0x3e)');
        };
        const res = await call('gattConnect', OWNER, { address: DEV1 });
        expect(res.error.code).to.equal('LINK_FAILED');
        expect(res.error.error).to.equal('Connection Failed to be Established (0x3e)');
        expect(res.error.hciStatus).to.equal(62);
        expect(res.error.rssi).to.equal(-84);
        expect(res.error.rssiAgeMs).to.be.at.least(0);
        expect(p.connectCalls).to.equal(1);
        expect(of('link').map(m => m.address)).to.deep.equal([DEV1, null]);
    });

    describe('peripherals that noble threw away', () => {
        it('a power loss empties the device cache: the connect waits for a fresh advertisement', async () => {
            const { noble, call } = setup({ peripheralFreshMs: 5000 });
            await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
            const stale = noble.advertise({ address: DEV1 });
            noble.state = 'poweredOff';
            noble.emit('stateChange', 'poweredOff');
            noble.state = 'poweredOn';
            noble.emit('stateChange', 'poweredOn');
            // a real noble creates a new peripheral object for the next advertisement
            noble.peripherals.delete(DEV1);
            const connect = call('gattConnect', OWNER, { address: DEV1, discoverTimeoutMs: 1000 });
            await sleep(60);
            expect(stale.connectCalls).to.equal(0);
            const fresh = noble.advertise({ address: DEV1 });
            expect(fresh).to.not.equal(stale);
            const res = await connect;
            expect(res.result.connectionId).to.equal('gatt1');
            expect(stale.connectCalls).to.equal(0);
            expect(fresh.connectCalls).to.equal(1);
        });

        it('the cache is cleared from the state noble reports, not from the scanner', async () => {
            const { noble, call } = setup({ peripheralFreshMs: 5000 });
            await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
            const stale = noble.advertise({ address: DEV1 });
            // noble.state stays poweredOn: the scanner has not seen the change, only the event says so
            noble.emit('stateChange', 'poweredOff');
            const connect = call('gattConnect', OWNER, { address: DEV1, discoverTimeoutMs: 100 });
            const res = await connect;
            expect(res.error).to.not.equal(undefined);
            expect(stale.connectCalls).to.equal(0);
        });

        it('a device that is cached but unknown to noble is not connected', async () => {
            const { noble, call } = setup({ peripheralFreshMs: 5000 });
            await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
            const p = noble.advertise({ address: DEV1 });
            noble._peripherals = new Map();
            const res = await call('gattConnect', OWNER, { address: DEV1, discoverTimeoutMs: 50 });
            expect(res.error.code).to.equal('DEVICE_NOT_SEEN');
            expect(p.connectCalls).to.equal(0);
            // known to noble again: the cached object is used
            noble._peripherals.set(p.id, p);
            noble.advertise({ address: DEV1 });
            const ok = await call('gattConnect', OWNER, { address: DEV1, discoverTimeoutMs: 50 });
            expect(ok.result.connectionId).to.be.a('string');
        });
    });

    describe('forgetting devices in the tables of noble', () => {
        const FORGET = { nobleForgetMs: 120, peripheralFreshMs: 20 };
        const TABLES = ['_services', '_characteristics', '_descriptors'];
        const BINDING_TABLES = ['_addresses', '_addresseTypes', '_connectable', 'scannable'];
        const DEV3 = 'aa:bb:cc:dd:ee:03';
        const idOf = address => address.replace(/:/g, '');

        // How many of the ten per-device tables of noble hold the device.
        function entries(noble, address) {
            const id = idOf(address);
            let n = noble._peripherals.has(id) ? 1 : 0;
            n += noble._discoveredPeripherals.has(id) ? 1 : 0;
            n += TABLES.filter(t => id in noble[t]).length;
            n += BINDING_TABLES.filter(t => id in noble._bindings[t]).length;
            n += address in noble._bindings._gap._discoveries ? 1 : 0;
            return n;
        }
        const forgotLines = ctx => ctx.of('log').filter(m => m.level === 'debug' && /^Forgot \d+ devices/.test(m.msg));
        const warnLines = ctx => ctx.of('log').filter(m => m.level === 'warn' && /Unknown noble version/.test(m.msg));

        it('a silent device disappears from all ten tables, a device that keeps advertising stays', async () => {
            const ctx = setup(FORGET);
            const { noble } = ctx;
            await ctx.call('setFilters', OWNER, { filters: [{ macs: [DEV2] }] });
            noble.advertise({ address: DEV1 });
            noble.advertise({ address: DEV2 });
            expect(entries(noble, DEV1)).to.equal(10);
            const keep = setInterval(() => noble.advertise({ address: DEV2 }), 10);
            try {
                await waitFor(() => entries(noble, DEV1) === 0, 1500, 'DEV1 forgotten');
                expect(entries(noble, DEV2)).to.equal(10);
                expect(ctx.engine.nobleSeen.has(idOf(DEV1))).to.equal(false);
                expect(ctx.engine.nobleSeen.has(idOf(DEV2))).to.equal(true);
                const lines = forgotLines(ctx);
                expect(lines).to.have.length(1);
                expect(lines[0].msg).to.equal('Forgot 1 devices that noble had not seen for 10 min (1 left)');
                expect(warnLines(ctx)).to.deep.equal([]);
            } finally {
                clearInterval(keep);
            }
        });

        it('a device in use stays: connecting, connected or disconnecting; disconnected and error go', async () => {
            const { noble } = setup(FORGET);
            const states = { [DEV1]: 'connecting', [DEV2]: 'connected', [DEV3]: 'disconnecting' };
            const gone = { 'aa:bb:cc:dd:ee:04': 'disconnected', 'aa:bb:cc:dd:ee:05': 'error' };
            for (const [address, state] of Object.entries({ ...states, ...gone })) {
                noble.advertise({ address }).state = state;
            }
            await waitFor(() => Object.keys(gone).every(a => entries(noble, a) === 0), 1500, 'idle devices forgotten');
            await sleep(100);
            for (const address of Object.keys(states)) {
                expect(entries(noble, address), address).to.equal(10);
            }
        });

        it('a device stays while it is the pending connection, queued, connected in the proxy or awaited', async () => {
            const ctx = setup(FORGET);
            const { noble, call } = ctx;
            const pending = noble.advertise({ address: DEV1 });
            const queued = noble.advertise({ address: DEV2 });
            noble._bindings._pendingConnectionUuid = pending.id;
            noble._bindings._connectionQueue.push({ id: queued.id, address: DEV2, addressType: 'public', params: {} });
            // connected through the proxy while noble's own state says nothing about it
            await call('setFilters', OWNER, { filters: [{ macs: [DEV3] }] });
            const linked = noble.advertise({ address: DEV3 });
            const conn = await call('gattConnect', OWNER, { address: DEV3, discoverTimeoutMs: 500 });
            expect(conn.result.connectionId).to.be.a('string');
            linked.state = 'disconnected';
            // awaited: advertised once, stale in the cache, a gattConnect now scans for it
            const awaited = noble.advertise({ address: 'aa:bb:cc:dd:ee:04' });
            await sleep(60);
            const waiting = call('gattConnect', OWNER, { address: 'aa:bb:cc:dd:ee:04', discoverTimeoutMs: 500 });
            await sleep(300);
            for (const address of [DEV1, DEV2, DEV3, 'aa:bb:cc:dd:ee:04']) {
                expect(entries(noble, address), address).to.equal(10);
            }
            expect((await waiting).error.code).to.equal('DEVICE_NOT_SEEN');
            expect(awaited.connectCalls).to.equal(0);
            // all of it ends: they go, because they stay silent
            noble._bindings._pendingConnectionUuid = null;
            noble._bindings._connectionQueue.length = 0;
            await call('gattDisconnect', OWNER, { connectionId: conn.result.connectionId });
            await waitFor(
                () => [DEV1, DEV2, DEV3, 'aa:bb:cc:dd:ee:04'].every(a => entries(noble, a) === 0),
                1500,
                'all forgotten',
            );
        });

        it('a device stays while a gattConnect to it is in progress, even if noble still says disconnected', async () => {
            const ctx = setup(FORGET);
            const { noble, call } = ctx;
            await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
            const p = noble.advertise({ address: DEV1 });
            // the connect is under way, but noble's state of the peripheral has not changed yet
            // (as while the connect waits for its turn or for the scan pause)
            let fail;
            p.connectAsync = () => new Promise((_resolve, reject) => (fail = reject));
            const connecting = call('gattConnect', OWNER, { address: DEV1, discoverTimeoutMs: 500, connectTimeoutMs: 5000 });
            await waitFor(() => typeof fail === 'function', 1000, 'connect started');
            expect(p.state).to.equal('disconnected');
            await sleep(400);
            expect(entries(noble, DEV1)).to.equal(10);
            expect(forgotLines(ctx)).to.deep.equal([]);
            // the connect ends: the device goes, because it stays silent
            fail(new Error('connect failed'));
            expect((await connecting).error).to.be.an('object');
            await waitFor(() => entries(noble, DEV1) === 0, 1500, 'forgotten after the connect ended');
        });

        it('a device that advertises again gets a new peripheral, and a connect to it works', async () => {
            const { noble, call } = setup(FORGET);
            await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
            const old = noble.advertise({ address: DEV1 });
            await waitFor(() => entries(noble, DEV1) === 0, 1500, 'forgotten');
            const fresh = noble.advertise({ address: DEV1 });
            expect(fresh).to.not.equal(old);
            expect(entries(noble, DEV1)).to.equal(10);
            const res = await call('gattConnect', OWNER, { address: DEV1, discoverTimeoutMs: 500 });
            expect(res.result.connectionId).to.be.a('string');
            expect(fresh.connectCalls).to.equal(1);
            expect(old.connectCalls).to.equal(0);
        });

        it('wrong shapes: nothing is deleted and there is exactly one warning', async () => {
            const ctx = setup(FORGET);
            const { noble } = ctx;
            noble.advertise({ address: DEV1 });
            const table = noble._peripherals;
            noble._peripherals = { [idOf(DEV1)]: noble.peripherals.get(DEV1) };
            await sleep(500);
            expect(idOf(DEV1) in noble._peripherals).to.equal(true);
            expect(noble._services).to.have.property(idOf(DEV1));
            expect(noble._bindings._addresses).to.have.property(idOf(DEV1));
            expect(warnLines(ctx)).to.have.length(1);
            expect(warnLines(ctx)[0].msg).to.contain('noble tables');
            expect(forgotLines(ctx)).to.deep.equal([]);
            noble._peripherals = table;
        });

        it('without the gap table only the noble tables are forgotten, with one warning', async () => {
            const ctx = setup(FORGET);
            const { noble } = ctx;
            noble.advertise({ address: DEV1 });
            noble._bindings._gap = null;
            await waitFor(() => !noble._peripherals.has(idOf(DEV1)), 1500, 'noble tables pruned');
            await sleep(100);
            expect(noble._discoveredPeripherals.has(idOf(DEV1))).to.equal(false);
            for (const t of TABLES) {
                expect(noble[t]).to.not.have.property(idOf(DEV1));
            }
            for (const t of BINDING_TABLES) {
                expect(noble._bindings[t]).to.have.property(idOf(DEV1));
            }
            expect(warnLines(ctx)).to.have.length(1);
            expect(warnLines(ctx)[0].msg).to.contain('gap table');
        });

        it('a noble without these tables does not break the tick', async () => {
            const ctx = setup(FORGET);
            delete ctx.noble._bindings;
            delete ctx.noble._peripherals;
            ctx.noble.advertise = undefined;
            await sleep(150);
            expect(warnLines(ctx)).to.have.length(1);
        });

        it('noble 2.8 fills exactly the tables that are pruned', () => {
            let Noble;
            try {
                Noble = require('@stoprocent/noble/lib/noble.js');
            } catch {
                // the module may export differently; fall through to the check below
            }
            Noble = Noble && (Noble.Noble || Noble.default || Noble);
            expect(Noble, 'noble class').to.be.a('function');
            const instance = Object.create(Noble.prototype);
            instance._peripherals = new Map();
            instance._discoveredPeripherals = new Set();
            instance._services = {};
            instance._characteristics = {};
            instance._descriptors = {};
            const before = {};
            for (const [k, v] of Object.entries(instance)) {
                before[k] = v instanceof Map || v instanceof Set ? v.size : Object.keys(v).length;
            }
            instance._onDiscover('aabbccddee01', 'aa:bb:cc:dd:ee:01', 'public', true, {}, -60, false);
            const changed = Object.keys(instance).filter(k => {
                const v = instance[k];
                return (v instanceof Map || v instanceof Set ? v.size : Object.keys(v).length) !== before[k];
            });
            // _createPeripheral fills four of them; _onDiscover (which calls it) adds _discoveredPeripherals
            expect(changed.sort()).to.deep.equal([
                '_characteristics',
                '_descriptors',
                '_discoveredPeripherals',
                '_peripherals',
                '_services',
            ]);
            // the engine accepts such tables
            const ctx = setup(FORGET);
            Object.assign(ctx.noble, {
                _peripherals: instance._peripherals,
                _discoveredPeripherals: instance._discoveredPeripherals,
                _services: instance._services,
                _characteristics: instance._characteristics,
                _descriptors: instance._descriptors,
            });
            return sleep(300).then(() => {
                expect(warnLines(ctx)).to.deep.equal([]);
                expect(instance._peripherals.size).to.equal(0);
                expect(instance._discoveredPeripherals.size).to.equal(0);
                expect(instance._services).to.deep.equal({});
            });
        });
    });

    it('connect reports conns before res and pushes notifications to the owner', async () => {
        const { noble, call, sent } = setup({ peripheralFreshMs: 2000 });
        await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
        const p = noble.advertise({ address: DEV1 });
        const res = await call('gattConnect', OWNER, { address: DEV1 });
        expect(res.result.connectionId).to.equal('gatt1');
        expect(res.result.characteristics).to.deep.equal([
            { serviceUuid: 'fff0', uuid: 'fff1', properties: p.ch.properties },
        ]);
        const connsAt = sent.findIndex(m => m.t === 'conns' && m.list.length === 1);
        expect(connsAt).to.be.greaterThan(-1);
        expect(connsAt).to.be.lessThan(sent.indexOf(res));
        expect(sent[connsAt].list[0]).to.include({ connectionId: 'gatt1', owner: OWNER, address: DEV1 });

        const sub = await call('gattSubscribe', OWNER, { connectionId: 'gatt1', service: 'fff0', characteristic: 'fff1' });
        expect(sub.error).to.equal(undefined);
        p.ch.emit('data', Buffer.from('0102', 'hex'), true);
        expect(sent.filter(m => m.t === 'push')).to.deep.equal([
            {
                t: 'push',
                to: OWNER,
                command: 'gattNotify',
                message: { connectionId: 'gatt1', service: 'fff0', characteristic: 'fff1', data: '0102' },
            },
        ]);
    });

    it('diagScan collects devices and keeps the scan for subscribers', async () => {
        const { noble, call } = setup();
        await call('setFilters', OWNER, { filters: [{}] });
        const first = call('diagScan', OWNER, { ms: 50 });
        // a parallel one is refused at once
        const second = await call('diagScan', OWNER, { ms: 50 });
        expect(second.error).to.deep.equal({ error: 'A diagnostic scan is already running', code: 'BUSY' });
        noble.advertise({ address: DEV1, localName: 'one', rssi: -70 });
        noble.advertise({ address: DEV2, rssi: -50 });
        const res = await first;
        expect(res.result).to.deep.equal([
            { address: DEV2, localName: '', rssi: -50 },
            { address: DEV1, localName: 'one', rssi: -70 },
        ]);
        expect(noble.stopCalls).to.equal(0);
    });

    it('diagScan without subscribers stops the scan afterwards', async () => {
        const { noble, call } = setup();
        const res = await call('diagScan', OWNER, { ms: 30 });
        expect(res.result).to.deep.equal([]);
        expect(noble.startCalls).to.equal(1);
        expect(noble.stopCalls).to.equal(1);
    });

    it('silence: first a scan restart, then a fail', async () => {
        const { noble, call, of } = setup({ silenceMs: 60 });
        await call('setFilters', OWNER, { filters: [{}] });
        noble.advertise({ address: DEV1 });
        await waitFor(() => noble.startCalls === 2, 1000, 'scan restart');
        expect(of('fail')).to.deep.equal([]);
        const fail = await waitFor(() => of('fail')[0], 1000, 'fail');
        expect(fail.reason).to.match(/scan delivers no advertisements for \d+ s/);
    });

    it('a scan that cannot be started is reported as fail', async () => {
        const { noble, call, of } = setup();
        noble.startImpl = () => Promise.reject(new Error('Command Disallowed (0xc)'));
        const res = await call('setFilters', OWNER, { filters: [{}] });
        expect(res.error.error).to.equal('Command Disallowed (0xc)');
        const fail = await waitFor(() => of('fail')[0], 1000, 'fail');
        expect(fail.reason).to.match(/BLE scan cannot be started: Command Disallowed \(0xc\)/);
    });

    it('state follows power', async () => {
        const { noble, of } = setup();
        expect(of('state').pop()).to.deep.equal({ t: 'state', powerState: 'poweredOn', scanning: false });
        noble.state = 'poweredOff';
        noble.emit('stateChange', 'poweredOff');
        expect(of('state').pop()).to.deep.equal({ t: 'state', powerState: 'poweredOff', scanning: false });
    });

    it('state reports scanning flips', async () => {
        const { call, of } = setup();
        await call('setFilters', OWNER, { filters: [{}] });
        expect(of('state').pop().scanning).to.equal(true);
        await call('setFilters', OWNER, { filters: [] });
        expect(of('state').pop().scanning).to.equal(false);
    });

    it('unknown method → INVALID_ARGUMENT', async () => {
        const { call } = setup();
        const res = await call('frobnicate', OWNER, {});
        expect(res.error).to.deep.equal({ error: 'Unknown method "frobnicate"', code: 'INVALID_ARGUMENT' });
    });

    it("dropOwner closes the owner's connections", async () => {
        const { noble, call } = setup({ peripheralFreshMs: 2000 });
        await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
        const p = noble.advertise({ address: DEV1 });
        await call('gattConnect', OWNER, { address: DEV1 });
        const res = await call('dropOwner', OWNER, {});
        expect(res.result).to.deep.equal({ closed: 1 });
        expect(p.disconnectCalls).to.equal(1);
    });

    it('shutdown stops the scan and disconnects', async () => {
        const { engine, noble, call } = setup({ peripheralFreshMs: 2000 });
        await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
        const p = noble.advertise({ address: DEV1 });
        await call('gattConnect', OWNER, { address: DEV1 });
        await engine.shutdown();
        expect(p.disconnectCalls).to.equal(1);
        expect(noble.scanning).to.equal(false);
        expect(noble.stopCalls).to.be.at.least(1);
        const late = await engine.request('setFilters', OWNER, { filters: [] }).catch(e => e);
        expect(late.code).to.equal('RADIO_UNAVAILABLE');
    });

    it('shutdown does not wait for a scan stop that hangs', async () => {
        const { engine, noble, call } = setup({ peripheralFreshMs: 2000, shutdownWaitMs: 150 });
        await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
        const p = noble.advertise({ address: DEV1 });
        await call('gattConnect', OWNER, { address: DEV1 });
        noble.stopImpl = never;
        const started = Date.now();
        await engine.shutdown();
        // the disconnect ran next to the hanging stop, and shutdown came back at its own limit
        expect(p.disconnectCalls).to.equal(1);
        expect(Date.now() - started).to.be.below(1000);
    });

    it('shutdown ends a running diagnostic scan at once with RADIO_UNAVAILABLE', async () => {
        const { engine, call } = setup({ peripheralFreshMs: 2000 });
        const running = call('diagScan', OWNER, { ms: 5000 });
        await sleep(30);
        const started = Date.now();
        await engine.shutdown();
        const res = await running;
        expect(Date.now() - started).to.be.below(1000);
        expect(res.error.code).to.equal('RADIO_UNAVAILABLE');
        expect(res.error.error).to.equal('Bluetooth gateway is stopping');
    });

    describe('defence in depth', () => {
        it('an invalid filter rejects the whole setFilters and keeps the previous filters', async () => {
            const { noble, call, of } = setup();
            await call('setFilters', OWNER, { filters: [{ macs: [DEV1] }] });
            const bad = await call('setFilters', OWNER, {
                filters: [{ macs: [DEV2] }, { manufacturerId: -1 }],
            });
            expect(bad.error.code).to.equal('INVALID_ARGUMENT');
            expect(bad.error.error).to.equal('filter.manufacturerId must be an integer between 0 and 65535');
            const notArray = await call('setFilters', OWNER, { filters: 'all' });
            expect(notArray.error.code).to.equal('INVALID_ARGUMENT');
            const notObject = await call('setFilters', OWNER, { filters: [{ macs: [DEV2] }, null] });
            expect(notObject.error.code).to.equal('INVALID_ARGUMENT');
            const wrongType = await call('setFilters', OWNER, { filters: [{ macs: 'x' }] });
            expect(wrongType.error.code).to.equal('INVALID_ARGUMENT');
            // the previous filter is still in force: DEV1 passes, DEV2 does not
            noble.advertise({ address: DEV1 });
            noble.advertise({ address: DEV2 });
            await sleep(80);
            const forwarded = of('ads').flatMap(m => m.ads.map(a => a.address));
            expect(forwarded).to.deep.equal([DEV1]);
            expect(noble.stopCalls).to.equal(0);
        });

        it('an exception while handling an advertisement does not escape into noble', async () => {
            const { engine, noble, call, of } = setup();
            await call('setFilters', OWNER, { filters: [{ serviceUuids: ['fff0'] }] });
            // a service UUID that is not a string makes the filter throw
            const badAd = { address: DEV2, serviceUuids: [123] };
            expect(() => noble.advertise(badAd)).to.not.throw();
            expect(() => noble.advertise({ address: 'aa:bb:cc:dd:ee:03', serviceUuids: [123] })).to.not.throw();
            expect(() => noble.advertise({ address: 'aa:bb:cc:dd:ee:04', serviceUuids: [123] })).to.not.throw();
            expect(engine.stats().adErrors).to.equal(3);
            // the debug log is throttled: one line for three failures
            const lines = of('log').filter(m => /Advertisement handling failed/.test(m.msg));
            expect(lines).to.have.length(1);
            expect(lines[0].level).to.equal('debug');
            // later advertisements are still handled
            noble.advertise({ address: DEV1, serviceUuids: ['fff0'] });
            await waitFor(() => of('ads').length === 1, 500, 'bundle');
            expect(of('ads')[0].ads.map(a => a.address)).to.deep.equal([DEV1]);
        });

        it('the silence watchdog stays quiet while the controller is not powered on', async () => {
            const { engine, noble, call, of } = setup({ silenceMs: 60 });
            await call('setFilters', OWNER, { filters: [{}] });
            noble.state = 'poweredOff';
            noble.emit('stateChange', 'poweredOff');
            await sleep(400);
            expect(of('fail')).to.deep.equal([]);
            expect(engine.stats().scanRestarts).to.equal(0);
        });

        it('a scan that is wanted but not running: restart, then fail even if nothing was heard before', async () => {
            const { engine, noble, call, of } = setup({ silenceMs: 60 });
            await call('setFilters', OWNER, { filters: [{}] });
            // no advertisement ever arrived; now the stack stops the scan and no start works any more
            noble.startImpl = never;
            noble.emit('scanStop');
            const fail = await waitFor(() => of('fail')[0], 1500, 'fail');
            expect(fail.reason).to.match(/^scan is wanted but not running for \d+ s$/);
            expect(engine.stats().scanRestarts).to.equal(1);
        });
    });
});
