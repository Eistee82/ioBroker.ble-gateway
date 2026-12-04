// The adapter class (build/main.js) with a stub of @iobroker/adapter-core and the real
// radio process with the simulated noble (test/helpers/fake-noble.js).
const path = require('node:path');
const Module = require('node:module');
const { expect } = require('chai');

const FAKE_NOBLE = path.join(__dirname, '../helpers/fake-noble.js');
const FROM = 'system.adapter.test.0';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(cond, timeoutMs = 3000, what = 'condition') {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const value = cond();
        if (value) {
            return value;
        }
        if (Date.now() > end) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await sleep(10);
    }
}

// What the adapter uses of js-controller's Adapter class, recording what it does.
class StubAdapter {
    constructor(options) {
        this.options = options;
        this.namespace = 'ble-gateway.0';
        this.config = { hciDevice: 0, scanDurationMs: 8000 };
        this.logs = [];
        const log = level => msg => this.logs.push([level, msg]);
        this.log = { level: 'info', info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') };
        this.sent = [];
        this.states = new Map();
        this.watched = [];
        this.unwatched = [];
        this.failStates = false;
    }

    setTimeout(cb, ms) {
        return setTimeout(cb, ms);
    }

    clearTimeout(t) {
        clearTimeout(t);
    }

    setInterval(cb, ms) {
        return setInterval(cb, ms);
    }

    clearInterval(t) {
        clearInterval(t);
    }

    delay(ms) {
        return sleep(ms);
    }

    sendTo(to, command, message, callback) {
        this.sent.push({ to, command, message, callback });
    }

    async setStateAsync(id, val) {
        if (this.failStates) {
            throw new Error('DB closed');
        }
        this.states.set(id, val);
    }

    async subscribeForeignStatesAsync(id) {
        this.watched.push(id);
    }

    async unsubscribeForeignStatesAsync(id) {
        this.unwatched.push(id);
    }
}

function loadMain() {
    const load = Module._load;
    Module._load = function (request, ...rest) {
        return request === '@iobroker/adapter-core' ? { Adapter: StubAdapter } : load.call(this, request, ...rest);
    };
    try {
        delete require.cache[require.resolve('../../build/main')];
        return require('../../build/main');
    } finally {
        Module._load = load;
    }
}

describe('adapter (main.ts) with a stub of js-controller', () => {
    let adapter;
    let nextCallback;
    let previousEnv;

    // Sends a message to the adapter the way js-controller does; resolves with the reply.
    const request = (command, message, from = FROM) =>
        new Promise((resolve, reject) => {
            const id = nextCallback++;
            const timer = setTimeout(() => {
                clearInterval(check);
                reject(new Error(`no reply to ${command}`));
            }, 4000);
            const check = setInterval(() => {
                const reply = adapter.sent.find(s => s.callback && s.callback.id === id);
                if (reply) {
                    clearTimeout(timer);
                    clearInterval(check);
                    resolve(reply.message);
                }
            }, 5);
            adapter.options.message({ command, message, from, callback: { id, ack: false, time: Date.now() } });
        });
    const aliveId = owner => `system.adapter.${owner}.alive`;

    beforeEach(async () => {
        previousEnv = process.env.IOBROKER_BLE_GATEWAY_TEST_NOBLE;
        process.env.IOBROKER_BLE_GATEWAY_TEST_NOBLE = FAKE_NOBLE;
        nextCallback = 1;
        adapter = loadMain()({});
        await adapter.options.ready();
    });

    afterEach(async () => {
        await new Promise(resolve => adapter.options.unload(resolve));
        if (previousEnv === undefined) {
            delete process.env.IOBROKER_BLE_GATEWAY_TEST_NOBLE;
        } else {
            process.env.IOBROKER_BLE_GATEWAY_TEST_NOBLE = previousEnv;
        }
    });

    describe('requests the gateway does not know', () => {
        it('an unknown command is answered with INVALID_ARGUMENT', async () => {
            const res = await request('foo', {});
            expect(res.code).to.equal('INVALID_ARGUMENT');
            expect(res.error).to.equal('Unknown command "foo"');
            // the default command of sendTo(instance, message)
            expect((await request('send', 'hello')).code).to.equal('INVALID_ARGUMENT');
            // commands are case sensitive
            expect((await request('getstatus', {})).code).to.equal('INVALID_ARGUMENT');
        });

        it('a request without a command is answered, a reply that nobody waits for is not', async () => {
            const res = await request('', {});
            expect(res.code).to.equal('INVALID_ARGUMENT');
            expect(res.error).to.equal('Unknown command ""');
            const before = adapter.sent.length;
            await adapter.options.message({ command: 'foo', message: {}, from: FROM, callback: { id: 99, ack: true } });
            await adapter.options.message({ command: '', message: {}, from: FROM, callback: { id: 98, ack: true } });
            // without a callback nobody waits either
            await adapter.options.message({ command: 'foo', message: {}, from: FROM });
            await adapter.options.message({ command: '', message: {}, from: FROM });
            expect(adapter.sent.length).to.equal(before);
        });

        it('the known commands still work', async () => {
            const status = await request('getStatus', {});
            expect(status.radio.state).to.equal('stopped');
        });
    });

    describe('senders that cannot own subscriptions or connections', () => {
        const sub = { subscriptionId: 's', filter: { macs: ['11:22:33:44:55:66'] } };

        it('are rejected with INVALID_ARGUMENT and nothing is registered, watched or sent', async () => {
            for (const from of ['system.adapter.adapter', 'adapter', 'system.adapter.*', 'x *', 'system.adapter.a b.0', '']) {
                for (const [command, message] of [
                    ['subscribe', sub],
                    ['unsubscribe', {}],
                    ['gattConnect', { address: 'aa:bb:cc:dd:ee:ff' }],
                    ['gattDisconnect', { connectionId: 'gatt1' }],
                ]) {
                    const res = await request(command, message, from);
                    expect(res.code, `${command} from "${from}"`).to.equal('INVALID_ARGUMENT');
                    expect(res.error).to.equal(`sender ${from} cannot own subscriptions or connections`);
                }
            }
            expect(adapter.watched).to.deep.equal([]);
            const status = await request('getStatus', {});
            expect(status.subscribers).to.equal(0);
            expect(status.radio.state).to.equal('stopped');
        });

        it('get no answer without a callback; getStatus stays open to every sender', async () => {
            const before = adapter.sent.length;
            await adapter.options.message({ command: 'subscribe', message: sub, from: 'adapter' });
            expect(adapter.sent.length).to.equal(before);
            expect((await request('getStatus', {}, 'adapter')).subscribers).to.equal(0);
        });

        it('a normal sender still works', async () => {
            const res = await request('subscribe', sub, 'system.adapter.x.0');
            expect(res.ok).to.equal(true);
            expect(adapter.watched).to.deep.equal(['system.adapter.x.0.alive']);
            expect((await request('getStatus', {})).subscribers).to.equal(1);
        });
    });

    describe('requests with a callback that is no valid callback', () => {
        it('are not answered; a normal request is answered exactly once', async () => {
            const before = adapter.sent.length;
            for (const callback of ['x', {}, { id: '' }, { id: {} }, { id: null }, [], 5, true]) {
                await adapter.options.message({ command: 'getStatus', message: {}, from: FROM, callback });
                await adapter.options.message({ command: 'foo', message: {}, from: FROM, callback });
                await adapter.options.message({ command: 'subscribe', message: {}, from: 'adapter', callback });
            }
            expect(adapter.sent.length).to.equal(before);
            expect(adapter.logs.filter(l => l[0] === 'debug' && /no valid callback/.test(l[1]))).to.have.length(1);

            await request('getStatus', {});
            expect(adapter.sent.length).to.equal(before + 1);
            // a callback id that is a non-empty string is fine
            await adapter.options.message({ command: 'getStatus', message: {}, from: FROM, callback: { id: 'abc' } });
            expect(adapter.sent.length).to.equal(before + 2);
        });
    });

    describe('a subscriber that dies while the gateway unloads', () => {
        it('raises no unhandled rejection', async function () {
            this.timeout(10000);
            const rejections = [];
            const onRejection = r => rejections.push(r);
            process.on('unhandledRejection', onRejection);
            try {
                const res = await request(
                    'subscribe',
                    { subscriptionId: 's', filter: { macs: ['11:22:33:44:55:66'] } },
                    'system.adapter.x.0',
                );
                expect(res.ok).to.equal(true);
                await new Promise(resolve => adapter.options.unload(resolve));
                // js-controller has closed its connection by now
                adapter.failStates = true;
                adapter.options.stateChange('system.adapter.x.0.alive', { val: false });
                await sleep(200);
                expect(rejections).to.deep.equal([]);
            } finally {
                process.removeListener('unhandledRejection', onRejection);
            }
        });
    });

    describe('the alive watch of an owner without subscriptions', () => {
        it('stays while another connect of the owner is in flight', async function () {
            this.timeout(10000);
            const owner = 'h.0';
            const from = `system.adapter.${owner}`;
            // Both connects wait for devices that never advertise; the first one gives up much earlier.
            const first = request('gattConnect', { address: 'aa:bb:cc:dd:ee:09', discoverTimeoutMs: 300 }, from);
            const second = request('gattConnect', { address: 'aa:bb:cc:dd:ee:08', discoverTimeoutMs: 1500 }, from);
            expect((await first).code).to.equal('DEVICE_NOT_SEEN');
            // the second is still searching: a crash of the owner now must still be noticed
            expect(adapter.unwatched).to.deep.equal([]);
            expect((await second).code).to.equal('DEVICE_NOT_SEEN');
            await waitFor(() => adapter.unwatched.length === 1, 1000, 'unwatch');
            expect(adapter.unwatched).to.deep.equal([aliveId(owner)]);
            expect(adapter.watched).to.deep.equal([aliveId(owner)]);
        });
    });
});
