// RadioSupervisor against a fake child process.
const { expect } = require('chai');
const { EventEmitter } = require('node:events');
const { RadioSupervisor } = require('../../build/lib/radio-supervisor');
const { GATEWAY_STOPPING, RADIO_RESTARTING, RADIO_RESTART_ABORTED } = require('../../build/lib/errors');

const ADDR = 'aa:bb:cc:dd:ee:ff';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: t => clearTimeout(t),
    delay: ms => sleep(ms),
};

const TIMING = {
    heartbeatTimeoutMs: 100,
    checkIntervalMs: 10,
    backoffMs: [20, 40, 80],
    stableMs: 300,
    readyWaitMs: 150,
    powerLossMs: 60,
    unloadKillMs: 50,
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
        await sleep(2);
    }
}

async function failure(promise) {
    try {
        await promise;
    } catch (e) {
        return e;
    }
    throw new Error('expected a rejection');
}

let pidCounter = 1000;

// An onReq handler that answers every request with the same result.
const answer = result => (req, c) => c.msg({ t: 'res', id: req.id, result });
// The result of setFilters is { scanning: true }, everything else gets `other`.
const answerAll = other => (req, c) =>
    c.msg({ t: 'res', id: req.id, result: req.method === 'setFilters' ? { scanning: true } : other });

// A child process that sends a heartbeat every 20 ms, answers init with a state
// message and can answer requests; `kill` ends it with an exit event.
class FakeChild extends EventEmitter {
    constructor(options = {}) {
        super();
        this.options = { autoState: 'poweredOn', ...options };
        this.pid = ++pidCounter;
        this.connected = true;
        this.sent = [];
        this.killedWith = undefined;
        this.killedAt = 0;
        this.exitedAt = 0;
        this.createdAt = Date.now();
        this.hbOn = true;
        this.onReq = options.onReq;
        this.hbTimer = setInterval(() => {
            if (this.hbOn) {
                this.emit('message', { t: 'hb', lagMs: 0 });
            }
        }, 20);
    }

    send(msg) {
        this.sent.push(msg);
        if (msg.t === 'init') {
            if (this.options.autoState) {
                setImmediate(() => this.msg({ t: 'state', powerState: this.options.autoState, scanning: false }));
            }
            if (this.options.exitAfterInit) {
                setImmediate(() => this.exit(1, null));
            }
        } else if (msg.t === 'req') {
            this.onReq?.(msg, this);
        } else if (msg.t === 'shutdown') {
            this.options.onShutdown?.(this);
        }
        return true;
    }

    kill(signal) {
        this.killedWith = signal;
        this.killedAt = Date.now();
        if (!this.options.ignoreKill) {
            setImmediate(() => this.exit(null, signal));
        }
        return true;
    }

    exit(code, signal) {
        clearInterval(this.hbTimer);
        this.connected = false;
        this.exitedAt = Date.now();
        this.emit('exit', code, signal);
    }

    msg(m) {
        this.emit('message', m);
    }

    reqs(method) {
        return this.sent.filter(m => m.t === 'req' && (!method || m.method === method));
    }
}

describe('RadioSupervisor', () => {
    const supervisors = [];
    let children;
    let hciQueue;
    let logs;
    let calls;
    let offset;

    function setup(options = {}) {
        const { timing, childOptions, ...rest } = options;
        const sup = new RadioSupervisor({
            log: {
                debug: m => logs.push(['debug', m]),
                info: m => logs.push(['info', m]),
                warn: m => logs.push(['warn', m]),
                error: m => logs.push(['error', m]),
            },
            timers,
            title: 'io.test.0.radio',
            resolveHci: async () => {
                calls.resolve++;
                const next = hciQueue.length > 1 ? hciQueue.shift() : hciQueue[0];
                if (next instanceof Error) {
                    throw next;
                }
                return next;
            },
            debug: () => false,
            onAds: ads => calls.ads.push(ads),
            onPush: (to, command, message) => calls.push.push({ to, command, message }),
            onChange: () => {
                calls.change++;
            },
            spawn: hci => {
                const child = new FakeChild(childOptions ? childOptions(children.length) : {});
                child.hci = hci;
                children.push(child);
                return child;
            },
            timing: { ...TIMING, ...timing },
            now: () => Date.now() + offset,
            ...rest,
        });
        supervisors.push(sup);
        return sup;
    }

    // Starts the supervisor and waits until the first child is ready.
    async function ready(sup) {
        await sup.start();
        await waitFor(() => sup.isReady(), 500, 'ready');
        return children[0];
    }

    const warns = pattern => logs.filter(l => l[0] === 'warn' && pattern.test(l[1]));

    beforeEach(() => {
        children = [];
        hciQueue = [1];
        logs = [];
        calls = { resolve: 0, ads: [], push: [], change: 0 };
        offset = 0;
    });

    afterEach(async () => {
        for (const sup of supervisors.splice(0)) {
            await sup.stop();
        }
        for (const c of children) {
            clearInterval(c.hbTimer);
        }
    });

    it('spawns lazily, sends init and becomes ready on poweredOn', async () => {
        const sup = setup();
        expect(children).to.have.length(0);
        expect(sup.status().state).to.equal('stopped');
        await sup.start();
        expect(children).to.have.length(1);
        expect(children[0].hci).to.equal(1);
        expect(children[0].sent[0]).to.deep.equal({ t: 'init', hciId: 1, debug: false, title: 'io.test.0.radio' });
        expect(sup.isReady()).to.equal(false);
        const changes = calls.change;
        await waitFor(() => sup.isReady(), 500, 'ready');
        expect(calls.change).to.be.greaterThan(changes);
        expect(sup.hciId()).to.equal(1);
        expect(sup.controllerInfo()).to.deep.equal({ hciId: 1, powerState: 'poweredOn', scanning: false });
        expect(sup.status().state).to.equal('ready');
        expect(sup.status().pid).to.equal(children[0].pid);
    });

    it('the first start() fixes the controller', async () => {
        const seen = [];
        const sup = setup({
            resolveHci: async c => {
                seen.push(c);
                return 0;
            },
        });
        await sup.start('aa:bb:cc:dd:ee:ff');
        await sup.start(3);
        expect(seen).to.deep.equal(['aa:bb:cc:dd:ee:ff']);
    });

    it('request resolves with the result and rejects with the error payload as GatewayError', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.onReq = (req, c) => {
            if (req.payload.fail) {
                c.msg({ t: 'res', id: req.id, error: { error: 'Read timeout on fff1', code: 'TIMEOUT' } });
            } else {
                c.msg({ t: 'res', id: req.id, result: '2a' });
            }
        };
        expect(await sup.request('gattRead', 'h.0', { connectionId: 'gatt1' })).to.equal('2a');
        const e = await failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt1', fail: true }));
        expect(e.name).to.equal('GatewayError');
        expect(e.code).to.equal('TIMEOUT');
        expect(e.message).to.equal('Read timeout on fff1');
        const sent = child.reqs('gattRead')[0];
        expect(sent.owner).to.equal('h.0');
        // a void answer has no result field
        child.onReq = (req, c) => c.msg({ t: 'res', id: req.id });
        expect(await sup.request('gattDisconnect', 'h.0', { connectionId: 'gatt1' })).to.equal(undefined);
    });

    it('missing heartbeat -> SIGKILL, RADIO_RESTART, gattDisconnected, respawn after backoff', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.msg({ t: 'conns', list: [{ connectionId: 'gatt1', owner: 'h.0', address: ADDR, since: 1 }] });
        expect(sup.connections()).to.have.length(1);
        expect(sup.hasOwner('h.0')).to.equal(true);
        expect(sup.hasOwner('x.0')).to.equal(false);
        const open = failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt1' }));
        child.hbOn = false;
        const e = await open;
        expect(child.killedWith).to.equal('SIGKILL');
        expect(e.code).to.equal('RADIO_RESTART');
        expect(e.message).to.equal(RADIO_RESTART_ABORTED);
        expect(calls.push).to.deep.equal([
            {
                to: 'h.0',
                command: 'gattDisconnected',
                message: { connectionId: 'gatt1', address: ADDR, reason: 'radio restarted' },
            },
        ]);
        expect(sup.connections()).to.deep.equal([]);
        expect(sup.hasOwner('h.0')).to.equal(false);
        expect(sup.status().state).to.equal('restarting');
        await waitFor(() => children.length === 2, 500, 'second child');
        expect(children[1].createdAt - child.killedAt).to.be.at.least(19);
        expect(warns(/no heartbeat/)).to.have.length(1);
        expect(warns(/restarts in 0\.02 s/)).to.have.length(1);
    });

    it('the adapter being blocked itself does not kill a healthy worker', async () => {
        const sup = setup();
        const child = await ready(sup);
        // The heartbeats stay unread while this process is blocked ...
        child.hbOn = false;
        offset += 2000;
        await sleep(30);
        expect(child.killedWith).to.equal(undefined);
        // ... and arrive afterwards.
        child.hbOn = true;
        await sleep(200);
        expect(child.killedWith).to.equal(undefined);
        expect(children).to.have.length(1);
        expect(logs.some(l => l[0] === 'debug' && /blocked/.test(l[1]))).to.equal(true);
        // a really silent worker is still killed afterwards
        child.hbOn = false;
        await waitFor(() => child.killedWith === 'SIGKILL', 500, 'kill');
    });

    it('a blocked adapter still kills a hung worker after enough unblocked time', async () => {
        // A virtual clock: the adapter is blocked for 2 x checkIntervalMs at every check round.
        let clock = 1000000;
        const queue = [];
        const fake = {
            setTimeout: (cb, ms) => {
                const t = { at: clock + ms, cb, live: true };
                queue.push(t);
                return t;
            },
            clearTimeout: t => {
                if (t) {
                    t.live = false;
                }
            },
            delay: () => Promise.resolve(),
        };
        const sup = setup({
            timers: fake,
            now: () => clock,
            timing: { heartbeatTimeoutMs: 3000, checkIntervalMs: 1000, startupTimeoutMs: 1e9, offStartupTimeoutMs: 1e9 },
            childOptions: () => ({ autoState: '' }),
        });
        await sup.start();
        const child = children[0];
        child.hbOn = false;
        const start = clock;
        let rounds = 0;
        while (!child.killedWith && rounds < 50) {
            const live = queue.filter(t => t.live);
            const next = live.reduce((a, b) => (b.at < a.at ? b : a));
            next.live = false;
            clock = Math.max(clock, next.at) + 2000;
            rounds++;
            next.cb();
        }
        expect(child.killedWith).to.equal('SIGKILL');
        // only the unblocked time counts: 1 s per round, killed after more than 3 s of it
        expect(rounds).to.be.within(4, 5);
        expect(clock - start).to.be.above(3 * 3000);
        expect(sup.status().lastRestart.reason).to.match(/no heartbeat/);
    });

    it('a heartbeat that arrives before a late check does not move the heartbeat time past the present', async () => {
        let clock = 1000000;
        const queue = [];
        const fake = {
            setTimeout: (cb, ms) => {
                const t = { at: clock + ms, cb, live: true };
                queue.push(t);
                return t;
            },
            clearTimeout: t => {
                if (t) {
                    t.live = false;
                }
            },
            delay: () => Promise.resolve(),
        };
        const next = () => {
            const live = queue.filter(t => t.live);
            const n = live.reduce((a, b) => (b.at < a.at ? b : a));
            n.live = false;
            return n;
        };
        const sup = setup({
            timers: fake,
            now: () => clock,
            timing: { heartbeatTimeoutMs: 3000, checkIntervalMs: 1000, startupTimeoutMs: 1e9, offStartupTimeoutMs: 1e9 },
            childOptions: () => ({ autoState: '' }),
        });
        await sup.start();
        const child = children[0];
        child.hbOn = false;
        // This process is blocked for a long time; a heartbeat is processed right before the late check.
        const check = next();
        clock = check.at + 20000;
        child.msg({ t: 'hb', lagMs: 0 });
        check.cb();
        expect(child.killedWith).to.equal(undefined);
        // From now on the worker is silent and this process is no longer blocked.
        const silentSince = clock;
        let rounds = 0;
        while (!child.killedWith && rounds < 50) {
            const n = next();
            clock = Math.max(clock, n.at);
            rounds++;
            n.cb();
        }
        expect(child.killedWith).to.equal('SIGKILL');
        expect(clock - silentSince).to.be.within(3000, 5000);
    });

    it('filters survive a restart', async () => {
        const sup = setup();
        const child = await ready(sup);
        const filters = [{ macs: [ADDR] }];
        child.onReq = (req, c) => c.msg({ t: 'res', id: req.id, result: { scanning: true } });
        expect(await sup.setFilters(filters)).to.equal(true);
        expect(child.reqs('setFilters')).to.have.length(1);
        child.exit(1, null);
        await waitFor(() => children.length === 2, 500, 'second child');
        const second = children[1];
        await waitFor(() => second.reqs('setFilters').length > 0, 500, 'filters sent again');
        expect(second.reqs('setFilters')[0].payload).to.deep.equal({ filters });
        // not sent twice
        await sleep(50);
        expect(second.reqs('setFilters')).to.have.length(1);
    });

    it('the automatic re-send of the filters survives a rejection', async () => {
        const unhandled = [];
        const onUnhandled = e => unhandled.push(e);
        process.on('unhandledRejection', onUnhandled);
        try {
            // the second child cannot start its scan
            const failing = (req, c) =>
                c.msg({ t: 'res', id: req.id, error: { error: 'Scan could not be started', code: 'INTERNAL' } });
            const sup = setup({ childOptions: i => (i === 1 ? { onReq: failing } : {}) });
            const child = await ready(sup);
            child.onReq = (req, c) => c.msg({ t: 'res', id: req.id, result: { scanning: true } });
            await sup.setFilters([{}]);
            child.exit(1, null);
            await waitFor(() => children.length === 2 && children[1].reqs('setFilters').length > 0, 500, 'filters');
            await sleep(50);
            expect(unhandled).to.deep.equal([]);
            expect(logs.some(l => l[0] === 'debug' && /Scan could not be started/.test(l[1]))).to.equal(true);
            expect(sup.isReady()).to.equal(true);
        } finally {
            process.removeListener('unhandledRejection', onUnhandled);
        }
    });

    it('setFilters rejects when the radio process cannot start the scan', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.onReq = (req, c) =>
            c.msg({ t: 'res', id: req.id, error: { error: 'Scan could not be started', code: 'INTERNAL' } });
        const e = await failure(sup.setFilters([{}]));
        expect(e.message).to.equal('Scan could not be started');
    });

    it('an empty filter list does not start a stopped radio process', async () => {
        const sup = setup({ childOptions: () => ({ onReq: answer({ scanning: true }) }) });
        expect(await sup.setFilters([])).to.equal(false);
        expect(children).to.have.length(0);
        expect(sup.status().state).to.equal('stopped');
        // a non-empty list does
        expect(await sup.setFilters([{}])).to.equal(true);
        expect(children).to.have.length(1);
    });

    it('an empty filter list reaches a running radio process', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.onReq = (req, c) => c.msg({ t: 'res', id: req.id, result: { scanning: false } });
        expect(await sup.setFilters([])).to.equal(false);
        expect(child.reqs('setFilters')).to.have.length(1);
        expect(child.reqs('setFilters')[0].payload).to.deep.equal({ filters: [] });
    });

    it('restart delays follow the backoff and reset after a stable run', async () => {
        const sup = setup({ childOptions: i => ({ exitAfterInit: i < 4 }) });
        await sup.start();
        await waitFor(() => children.length === 5, 2000, 'five children');
        const gaps = [1, 2, 3, 4].map(i => children[i].createdAt - children[i - 1].exitedAt);
        expect(gaps[0]).to.be.at.least(19);
        expect(gaps[1]).to.be.at.least(39);
        expect(gaps[2]).to.be.at.least(79);
        expect(gaps[3]).to.be.at.least(79);
        expect(warns(/restarts in 0\.02 s/)).to.have.length(1);
        expect(warns(/restarts in 0\.04 s/)).to.have.length(1);
        expect(warns(/restarts in 0\.08 s/)).to.have.length(2);
        // the fifth child runs longer than stableMs
        await sleep(400);
        expect(children).to.have.length(5);
        children[4].exit(1, null);
        await waitFor(() => children.length === 6, 500, 'sixth child');
        expect(children[5].createdAt - children[4].exitedAt).to.be.at.least(19);
        expect(warns(/restarts in 0\.02 s/)).to.have.length(2);
        expect(sup.status().restarts).to.equal(5);
    });

    it('the in-flight connect address and the max lag are in the status', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.msg({ t: 'link', address: ADDR });
        child.msg({ t: 'hb', lagMs: 37 });
        child.hbOn = false;
        await waitFor(() => child.killedWith === 'SIGKILL', 500, 'kill');
        const status = sup.status();
        expect(status.lastRestart.address).to.equal(ADDR);
        expect(status.lastRestart.reason).to.match(/no heartbeat/);
        expect(status.lastRestart.ts).to.be.a('number');
        expect(status.restarts).to.equal(1);
        expect(status.maxLagMs).to.equal(37);
        // the max survives the restart
        await waitFor(() => children.length === 2, 500, 'second child');
        expect(sup.status().maxLagMs).to.equal(37);
    });

    it('a finished connect attempt is not named in the status', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.msg({ t: 'link', address: ADDR });
        child.msg({ t: 'link', address: null });
        child.msg({ t: 'fail', reason: 'something else' });
        expect(sup.status().lastRestart.address).to.equal(undefined);
    });

    it('controller lost for powerLossMs -> restart on the re-resolved controller', async () => {
        const sup = setup();
        const child = await ready(sup);
        hciQueue = [2];
        const t0 = Date.now();
        child.msg({ t: 'state', powerState: 'poweredOff', scanning: false });
        expect(sup.isReady()).to.equal(false);
        expect(sup.controllerInfo().powerState).to.equal('poweredOff');
        await waitFor(() => child.killedWith === 'SIGKILL', 500, 'kill');
        expect(Date.now() - t0).to.be.at.least(55);
        await waitFor(() => children.length === 2, 500, 'second child');
        expect(children[1].hci).to.equal(2);
        expect(sup.status().lastRestart.reason).to.match(/controller hci1 is poweredOff/);
        await waitFor(() => sup.isReady(), 500, 'ready again');
        expect(sup.hciId()).to.equal(2);
    });

    it('a controller that is back within powerLossMs does not restart the worker', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.msg({ t: 'state', powerState: 'poweredOff', scanning: false });
        await sleep(20);
        child.msg({ t: 'state', powerState: 'poweredOn', scanning: false });
        expect(sup.isReady()).to.equal(true);
        await sleep(150);
        expect(child.killedWith).to.equal(undefined);
        expect(children).to.have.length(1);
        expect(sup.status().restarts).to.equal(0);
    });

    it('a fail message restarts the worker', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.msg({ t: 'fail', reason: 'BLE scan cannot be started: no luck' });
        expect(child.killedWith).to.equal('SIGKILL');
        expect(sup.status().lastRestart.reason).to.equal('BLE scan cannot be started: no luck');
        expect(warns(/restarts in .*BLE scan cannot be started: no luck/)).to.have.length(1);
        await waitFor(() => children.length === 2, 500, 'second child');
    });

    it('a fail message while stopping or after stop starts no new child', async () => {
        const sup = setup();
        const child = await ready(sup);
        const stopping = sup.stop();
        child.msg({ t: 'fail', reason: 'late' });
        await stopping;
        child.msg({ t: 'fail', reason: 'later' });
        await sleep(150);
        expect(children).to.have.length(1);
        expect(sup.status().restarts).to.equal(0);
    });

    it('a fail message of a child that is no longer the current one is ignored', async () => {
        const sup = setup();
        const old = await ready(sup);
        old.msg({ t: 'fail', reason: 'first' });
        await waitFor(() => children.length === 2, 500, 'second child');
        await waitFor(() => sup.isReady(), 500, 'ready again');
        old.msg({ t: 'fail', reason: 'from the old one' });
        await sleep(150);
        expect(children).to.have.length(2);
        expect(sup.status().restarts).to.equal(1);
    });

    describe('a worker that never becomes ready', () => {
        const STARTUP = { startupTimeoutMs: 100, offStartupTimeoutMs: 300 };

        it('only unknown reported -> SIGKILL after startupTimeoutMs, respawn after the backoff', async () => {
            const sup = setup({ timing: STARTUP, childOptions: i => (i === 0 ? { autoState: '' } : {}) });
            await sup.start();
            const first = children[0];
            await sleep(60);
            expect(first.killedWith).to.equal(undefined);
            await waitFor(() => first.killedWith === 'SIGKILL', 500, 'kill');
            expect(Date.now() - first.createdAt).to.be.within(95, 250);
            expect(sup.status().restarts).to.equal(1);
            expect(sup.status().lastRestart.reason).to.equal('controller hci1 did not become ready (state=unknown)');
            expect(warns(/did not become ready/)).to.have.length(1);
            await waitFor(() => children.length === 2, 500, 'second child');
            expect(children[1].createdAt - first.killedAt).to.be.at.least(19);
            await waitFor(() => sup.isReady(), 500, 'ready');
        });

        it('only poweredOff reported -> no restart before offStartupTimeoutMs, restart after it', async () => {
            const sup = setup({
                timing: STARTUP,
                childOptions: i => (i === 0 ? { autoState: 'poweredOff' } : {}),
            });
            await sup.start();
            const first = children[0];
            await sleep(200);
            expect(first.killedWith).to.equal(undefined);
            await waitFor(() => first.killedWith === 'SIGKILL', 500, 'kill');
            expect(Date.now() - first.createdAt).to.be.within(295, 450);
            expect(sup.status().lastRestart.reason).to.equal(
                'controller hci1 did not become ready (state=poweredOff)',
            );
        });

        it('poweredOn within the timeout -> no restart', async () => {
            const sup = setup({ timing: STARTUP });
            await ready(sup);
            await sleep(250);
            expect(children).to.have.length(1);
            expect(children[0].killedWith).to.equal(undefined);
            expect(sup.status().restarts).to.equal(0);
        });

        it('poweredOn while waiting for a disabled controller -> no restart', async () => {
            const sup = setup({ timing: STARTUP, childOptions: () => ({ autoState: 'poweredOff' }) });
            await sup.start();
            await sleep(150);
            children[0].msg({ t: 'state', powerState: 'poweredOn', scanning: false });
            await sleep(300);
            expect(children).to.have.length(1);
            expect(children[0].killedWith).to.equal(undefined);
        });

        it('a second never-ready restart in a row is logged at debug only', async () => {
            const sup = setup({ timing: STARTUP, childOptions: i => (i < 2 ? { autoState: '' } : {}) });
            await sup.start();
            await waitFor(() => children.length === 3, 1500, 'third child');
            await waitFor(() => sup.isReady(), 500, 'ready');
            expect(sup.status().restarts).to.equal(2);
            expect(warns(/did not become ready/)).to.have.length(1);
            expect(logs.filter(l => l[0] === 'debug' && /did not become ready/.test(l[1]))).to.have.length(1);
        });

        it('other restart reasons keep their warning after a never-ready restart', async () => {
            const sup = setup({ timing: STARTUP, childOptions: i => (i === 0 ? { autoState: '' } : {}) });
            await sup.start();
            await waitFor(() => sup.isReady() && children.length === 2, 1000, 'second child ready');
            children[1].msg({ t: 'fail', reason: 'boom' });
            expect(warns(/restarts in .*boom/)).to.have.length(1);
        });
    });

    describe('requests that wait through a restart', () => {
        it('time out with RADIO_RESTART while the next worker has not reported poweredOn', async () => {
            const sup = setup({
                timing: { backoffMs: [10] },
                childOptions: i => (i === 1 ? { autoState: '' } : {}),
            });
            const child = await ready(sup);
            child.msg({ t: 'fail', reason: 'x' });
            const open = failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt1' }));
            await waitFor(() => children.length === 2, 500, 'second child');
            expect(sup.status().state).to.equal('starting');
            const e = await open;
            expect(e.code).to.equal('RADIO_RESTART');
            expect(e.message).to.equal(RADIO_RESTARTING);
        });

        it('time out with RADIO_UNAVAILABLE while the next worker reports poweredOff', async () => {
            const sup = setup({
                timing: { backoffMs: [10] },
                childOptions: i => (i === 1 ? { autoState: 'poweredOff' } : {}),
            });
            const child = await ready(sup);
            child.msg({ t: 'fail', reason: 'x' });
            const open = failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt1' }));
            await waitFor(() => children.length === 2, 500, 'second child');
            const e = await open;
            expect(e.code).to.equal('RADIO_UNAVAILABLE');
            expect(e.message).to.equal('Bluetooth adapter not powered on (state=poweredOff)');
        });

        it('a first start that was never ready keeps RADIO_UNAVAILABLE', async () => {
            const sup = setup({ childOptions: () => ({ autoState: '' }) });
            await sup.start();
            const e = await failure(sup.request('gattConnect', 'h.0', { address: ADDR }));
            expect(e.code).to.equal('RADIO_UNAVAILABLE');
            expect(e.message).to.equal('Bluetooth radio process is not ready');
        });
    });

    describe('dropOwner while no worker runs', () => {
        for (const [what, prepare] of [
            ['restarting', async (sup, child) => child.exit(1, null)],
            ['unavailable', async sup => sup.start()],
        ]) {
            it(`ends the queued requests of the dropped owner only (${what})`, async () => {
                let sup;
                let child;
                if (what === 'restarting') {
                    sup = setup({
                        timing: { backoffMs: [200], readyWaitMs: 1000 },
                        childOptions: () => ({ onReq: answerAll({ connectionId: 'gatt1' }) }),
                    });
                    child = await ready(sup);
                    await prepare(sup, child);
                    await waitFor(() => sup.status().state === 'restarting', 500, 'restarting');
                } else {
                    hciQueue = [new Error('no controller'), 1];
                    sup = setup({
                        timing: { backoffMs: [200], readyWaitMs: 1000 },
                        childOptions: () => ({ onReq: answerAll({ connectionId: 'gatt1' }) }),
                    });
                    await prepare(sup);
                    await waitFor(() => sup.status().state === 'unavailable', 500, 'unavailable');
                }
                const dropped = failure(sup.request('gattConnect', 'h.0', { address: ADDR }));
                const other = sup.request('gattConnect', 'h.1', { address: ADDR });
                expect(await sup.request('dropOwner', 'h.0', {})).to.deep.equal({ closed: 0 });
                const e = await dropped;
                expect(e.code).to.equal('NOT_FOUND');
                expect(await other).to.deep.equal({ connectionId: 'gatt1' });
                const last = children[children.length - 1];
                expect(last.reqs('gattConnect').map(r => r.owner)).to.deep.equal(['h.1']);
            });
        }
    });

    it('requests wait for readiness, then RADIO_UNAVAILABLE', async () => {
        const sup = setup({ childOptions: () => ({ autoState: 'poweredOff' }) });
        await sup.start();
        const t0 = Date.now();
        const e = await failure(sup.request('gattConnect', 'h.0', { address: ADDR }));
        expect(Date.now() - t0).to.be.at.least(140);
        expect(e.code).to.equal('RADIO_UNAVAILABLE');
        expect(e.message).to.equal('Bluetooth adapter not powered on (state=poweredOff)');
        // never ready: no restart for a controller that was never on
        expect(sup.status().restarts).to.equal(0);
    });

    it('a request during a restart resolves when the new worker is ready in time', async () => {
        const sup = setup({ childOptions: i => (i === 1 ? { onReq: answer('2a') } : {}) });
        const child = await ready(sup);
        child.msg({ t: 'fail', reason: 'x' });
        expect(sup.status().state).to.equal('restarting');
        expect(await sup.request('gattRead', 'h.0', { connectionId: 'gatt1' })).to.equal('2a');
        expect(children).to.have.length(2);
        expect(children[1].reqs('gattRead')).to.have.length(1);
    });

    it('a request during a restart that lasts too long fails with RADIO_RESTART', async () => {
        const sup = setup({ timing: { backoffMs: [1000] }, childOptions: () => ({ autoState: 'poweredOn' }) });
        const child = await ready(sup);
        child.msg({ t: 'fail', reason: 'x' });
        const e = await failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt1' }));
        expect(e.code).to.equal('RADIO_RESTART');
        expect(e.message).to.equal(RADIO_RESTARTING);
        expect(e.message).to.not.match(
            /Unknown Connection Identifier|Disconnected \d+|Connection Failed to be Established/i,
        );
    });

    it('requests without a running worker', async () => {
        const sup = setup();
        const e = await failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt7' }));
        expect(e.code).to.equal('NOT_FOUND');
        expect(e.message).to.equal('Unknown or closed connection "gatt7"');
        expect(await sup.request('dropOwner', 'h.0', {})).to.deep.equal({ closed: 0 });
        expect(children).to.have.length(0);
        expect(sup.status().state).to.equal('stopped');
    });

    it('gattConnect and diagScan start a stopped worker', async () => {
        const sup = setup({ childOptions: i => ({ onReq: answer(i === 0 ? { connectionId: 'gatt1' } : []) }) });
        expect(await sup.request('gattConnect', 'h.0', { address: ADDR })).to.deep.equal({ connectionId: 'gatt1' });
        const other = setup({ childOptions: () => ({ onReq: answer([]) }) });
        expect(await other.request('diagScan', 'adapter', { ms: 10 })).to.deep.equal([]);
        expect(children).to.have.length(2);
    });

    it('gattConnect and setFilters at once during a restart are both answered by the new worker', async () => {
        const sup = setup({ childOptions: i => (i === 1 ? { onReq: answerAll('connected') } : {}) });
        const child = await ready(sup);
        child.msg({ t: 'fail', reason: 'x' });
        const a = sup.request('gattConnect', 'h.0', { address: ADDR });
        const b = sup.setFilters([{}]);
        expect(await a).to.equal('connected');
        expect(await b).to.equal(true);
        // the stored filters are not sent a second time
        await sleep(30);
        expect(children[1].reqs('setFilters')).to.have.length(1);
    });

    it('an unresolvable controller is retried', async () => {
        const { GatewayError } = require('../../build/lib/errors');
        hciQueue = [new GatewayError('RADIO_UNAVAILABLE', 'No Bluetooth controller found'), 1];
        const sup = setup({ childOptions: () => ({ onReq: answer('connected') }) });
        const p = sup.request('gattConnect', 'h.0', { address: ADDR });
        await waitFor(() => sup.status().state === 'unavailable', 500, 'unavailable');
        expect(children).to.have.length(0);
        expect(await p).to.equal('connected');
        expect(calls.resolve).to.equal(2);
        expect(warns(/No Bluetooth controller found/)).to.have.length(1);
    });

    it('an unresolvable controller ends with RADIO_UNAVAILABLE and the reason, warned once', async () => {
        hciQueue = [new Error('Bluetooth controller aa:bb:cc:dd:ee:ff not found')];
        const sup = setup();
        const e = await failure(sup.request('gattConnect', 'h.0', { address: ADDR }));
        expect(e.code).to.equal('RADIO_UNAVAILABLE');
        expect(e.message).to.equal('Bluetooth controller aa:bb:cc:dd:ee:ff not found');
        expect(calls.resolve).to.be.greaterThan(1);
        expect(warns(/not found/)).to.have.length(1);
        expect(logs.filter(l => l[0] === 'debug' && /not found/.test(l[1])).length).to.be.greaterThan(0);
        expect(children).to.have.length(0);
    });

    it('a throwing spawn is a failed start that is retried', async () => {
        let n = 0;
        const sup = setup({
            spawn: hci => {
                n++;
                if (n === 1) {
                    throw new Error('spawn EAGAIN');
                }
                const child = new FakeChild();
                child.hci = hci;
                children.push(child);
                return child;
            },
        });
        await sup.start();
        expect(warns(/cannot start.*spawn EAGAIN/)).to.have.length(1);
        // a failed spawn is a restart like the others in the status
        expect(sup.status().restarts).to.equal(1);
        expect(sup.status().lastRestart.reason).to.match(/cannot start.*spawn EAGAIN/);
        await waitFor(() => sup.isReady(), 500, 'ready');
        expect(n).to.equal(2);
    });

    it('requests that wait through the backoff after a failed spawn get RADIO_RESTART', async () => {
        const sup = setup({
            timing: { readyWaitMs: 60, backoffMs: [500] },
            spawn: () => {
                throw new Error('spawn EAGAIN');
            },
        });
        await sup.start();
        const e = await failure(sup.request('gattConnect', 'h.0', { address: ADDR }));
        expect(e.code).to.equal('RADIO_RESTART');
        expect(e.message).to.equal(RADIO_RESTARTING);
    });

    it('stop() right after start() clears the startup timer', async () => {
        const sup = setup({
            timing: { startupTimeoutMs: 100, offStartupTimeoutMs: 100 },
            childOptions: () => ({ autoState: '' }),
        });
        await sup.start();
        await sup.stop();
        const logged = logs.length;
        await sleep(250);
        expect(children).to.have.length(1);
        expect(logs.length).to.equal(logged);
        expect(warns(/restarts in/)).to.have.length(0);
    });

    it('spawn errors are restarts too', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.emit('error', new Error('spawn failed'));
        expect(child.killedWith).to.equal('SIGKILL');
        expect(sup.status().lastRestart.reason).to.match(/radio process error: spawn failed/);
        await waitFor(() => children.length === 2, 500, 'second child');
        expect(children[1].createdAt - child.killedAt).to.be.at.least(19);
    });

    it('a broken IPC channel restarts the worker', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.connected = false;
        const e = await failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt1' }));
        expect(e.code).to.equal('RADIO_RESTART');
        expect(sup.status().lastRestart.reason).to.match(/cannot send to the radio process/);
        await waitFor(() => children.length === 2, 500, 'second child');
    });

    it('the next worker starts anyway when the old one does not exit', async () => {
        const sup = setup({
            timing: { exitWaitMs: 60 },
            childOptions: i => ({ ignoreKill: i === 0 }),
        });
        const child = await ready(sup);
        child.msg({ t: 'fail', reason: 'x' });
        await sleep(40);
        expect(children).to.have.length(1);
        await waitFor(() => children.length === 2, 500, 'second child');
        expect(children[1].createdAt - child.killedAt).to.be.at.least(79);
        expect(warns(/did not exit/)).to.have.length(1);
    });

    it('messages of a replaced worker are ignored', async () => {
        const sup = setup();
        const child = await ready(sup);
        child.msg({ t: 'fail', reason: 'x' });
        child.msg({ t: 'ads', ads: [{ address: ADDR }] });
        child.msg({ t: 'conns', list: [{ connectionId: 'gatt9', owner: 'h.0', address: ADDR, since: 1 }] });
        child.msg({ t: 'fail', reason: 'again' });
        expect(calls.ads).to.have.length(0);
        expect(sup.connections()).to.have.length(0);
        expect(warns(/restarts in/)).to.have.length(1);
    });

    it('late or unknown responses are ignored', async () => {
        const sup = setup({ timing: { requestSafetyMs: 50 } });
        const child = await ready(sup);
        child.msg({ t: 'res', id: 9999, result: 'x' });
        const e = await failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt1' }));
        expect(e.code).to.equal('INTERNAL');
        const id = child.reqs('gattRead')[0].id;
        // the answer comes too late, and twice
        child.msg({ t: 'res', id, result: 'late' });
        child.msg({ t: 'res', id, result: 'late' });
        expect(sup.isReady()).to.equal(true);
        expect(children).to.have.length(1);
    });

    it('the safety timeout of a diagnostic scan includes its duration', async () => {
        const sup = setup({ timing: { requestSafetyMs: 50 } });
        const child = await ready(sup);
        const p = sup.request('diagScan', 'adapter', { ms: 200 });
        await sleep(120);
        const id = child.reqs('diagScan')[0].id;
        child.msg({ t: 'res', id, result: [{ address: ADDR, localName: 'x', rssi: -50 }] });
        expect(await p).to.have.length(1);
    });

    it('the safety timeout of a connect includes the times it asked for', async () => {
        const sup = setup({ timing: { requestSafetyMs: 50 } });
        const child = await ready(sup);
        const p = sup.request('gattConnect', 'h.0', { address: ADDR, discoverTimeoutMs: 100, connectTimeoutMs: 100 });
        await sleep(120);
        child.msg({ t: 'res', id: child.reqs('gattConnect')[0].id, result: { connectionId: 'gatt1' } });
        expect(await p).to.deep.equal({ connectionId: 'gatt1' });
        // without the times it asked for, the plain limit applies
        const e = await failure(sup.request('gattConnect', 'h.0', { address: ADDR }));
        expect(e.code).to.equal('INTERNAL');
    });

    it('ads, pushes and log lines are forwarded', async () => {
        const sup = setup();
        const child = await ready(sup);
        const ads = [{ address: ADDR, rssi: -50 }];
        child.msg({ t: 'ads', ads });
        child.msg({ t: 'push', to: 'h.0', command: 'gattNotify', message: { connectionId: 'gatt1', data: '2a' } });
        child.msg({ t: 'log', level: 'info', msg: 'i' });
        child.msg({ t: 'log', level: 'debug', msg: 'd' });
        child.msg({ t: 'log', level: 'warn', msg: 'w' });
        child.msg({ t: 'log', level: 'error', msg: 'e' });
        expect(calls.ads).to.deep.equal([ads]);
        expect(calls.push).to.deep.equal([
            { to: 'h.0', command: 'gattNotify', message: { connectionId: 'gatt1', data: '2a' } },
        ]);
        expect(logs).to.deep.include.members([
            ['info', 'i'],
            ['debug', 'd'],
            ['warn', 'w'],
            ['error', 'e'],
        ]);
    });

    it('a throwing callback does not break the supervisor', async () => {
        const sup = setup({
            onAds: () => {
                throw new Error('boom');
            },
        });
        const child = await ready(sup);
        child.msg({ t: 'ads', ads: [{ address: ADDR }] });
        expect(sup.isReady()).to.equal(true);
        expect(logs.some(l => l[0] === 'error' && /boom/.test(l[1]))).to.equal(true);
    });

    it('stop() kills a worker that ignores shutdown', async () => {
        const sup = setup();
        const child = await ready(sup);
        const open = failure(sup.request('gattRead', 'h.0', { connectionId: 'gatt1' }));
        const t0 = Date.now();
        await sup.stop();
        expect(Date.now() - t0).to.be.at.least(45);
        expect(child.sent.some(m => m.t === 'shutdown')).to.equal(true);
        expect(child.killedWith).to.equal('SIGKILL');
        const e = await open;
        expect(e.code).to.equal('RADIO_UNAVAILABLE');
        expect(e.message).to.equal(GATEWAY_STOPPING);
        await sleep(200);
        expect(children).to.have.length(1);
        expect(sup.status().state).to.equal('stopped');
        const later = await failure(sup.request('gattConnect', 'h.0', { address: ADDR }));
        expect(later.code).to.equal('RADIO_UNAVAILABLE');
        expect(later.message).to.equal(GATEWAY_STOPPING);
    });

    it('stop() resolves early when the worker exits on shutdown', async () => {
        const sup = setup({
            timing: { unloadKillMs: 400 },
            childOptions: () => ({ onShutdown: c => setImmediate(() => c.exit(0, null)) }),
        });
        const child = await ready(sup);
        const t0 = Date.now();
        await sup.stop();
        expect(Date.now() - t0).to.be.below(200);
        expect(child.killedWith).to.equal(undefined);
        await sleep(100);
        expect(children).to.have.length(1);
    });

    it('stop() ends a start that is still waiting and requests that are waiting', async () => {
        hciQueue = [new Error('no controller')];
        const sup = setup({ timing: { readyWaitMs: 5000 } });
        const p = failure(sup.request('gattConnect', 'h.0', { address: ADDR }));
        await waitFor(() => sup.status().state === 'unavailable', 500, 'unavailable');
        await sup.stop();
        const e = await p;
        expect(e.code).to.equal('RADIO_UNAVAILABLE');
        expect(e.message).to.equal(GATEWAY_STOPPING);
        const resolves = calls.resolve;
        await sleep(150);
        expect(calls.resolve).to.equal(resolves);
        expect(children).to.have.length(0);
    });

    // Timers like those of js-controller: a delay above 32 bits throws.
    const strictTimers = {
        ...timers,
        setTimeout: (cb, ms) => {
            if (!(ms <= 2147483647)) {
                throw new Error(`Timeout (${ms}) is larger than a 32-bit signed integer (2147483647)`);
            }
            return setTimeout(cb, ms);
        },
    };

    describe('requests queued before the radio is ready', () => {
        const setupQueued = () =>
            setup({
                timers: strictTimers,
                timing: { readyWaitMs: 500 },
                childOptions: () => ({ autoState: false, onReq: answerAll({ connectionId: 'gatt1' }) }),
            });

        it('a diagnostic scan with a huge duration neither throws nor strands the other requests', async () => {
            const sup = setupQueued();
            const diag = sup.request('diagScan', 'adapter', { ms: 3e9 });
            const conn = sup.request('gattConnect', 'h.0', { address: ADDR });
            const filters = sup.setFilters([{}]);
            await waitFor(() => children.length === 1, 500, 'child');
            expect(() => children[0].msg({ t: 'state', powerState: 'poweredOn', scanning: false })).to.not.throw();
            expect(await conn).to.deep.equal({ connectionId: 'gatt1' });
            expect(await diag).to.deep.equal({ connectionId: 'gatt1' });
            expect(await filters).to.equal(true);
            expect(children[0].reqs().map(r => r.method)).to.have.members(['diagScan', 'gattConnect', 'setFilters']);
        });

        it('a request that cannot be dispatched is rejected and the others are still served', async () => {
            const sup = setupQueued();
            const bad = failure(
                sup.request('diagScan', 'adapter', {
                    get ms() {
                        throw new Error('broken payload');
                    },
                }),
            );
            const conn = sup.request('gattConnect', 'h.0', { address: ADDR });
            await waitFor(() => children.length === 1, 500, 'child');
            expect(() => children[0].msg({ t: 'state', powerState: 'poweredOn', scanning: false })).to.not.throw();
            expect((await bad).message).to.match(/broken payload/);
            expect(await conn).to.deep.equal({ connectionId: 'gatt1' });
        });
    });
});
