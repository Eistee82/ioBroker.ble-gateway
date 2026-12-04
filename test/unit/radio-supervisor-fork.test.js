// RadioSupervisor with real child processes.
const { expect } = require('chai');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { RadioSupervisor } = require('../../build/lib/radio-supervisor');

const BLOCKING_WORKER = path.join(__dirname, '../fixtures/blocking-worker.js');
const FAKE_NOBLE = path.join(__dirname, '../helpers/fake-noble.js');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: t => clearTimeout(t),
    delay: ms => sleep(ms),
};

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

describe('RadioSupervisor with real processes', function () {
    this.timeout(8000);

    const supervisors = [];
    let logs;
    let ads;
    let pids;

    function setup(options = {}) {
        const sup = new RadioSupervisor({
            log: {
                debug: m => logs.push(['debug', m]),
                info: m => logs.push(['info', m]),
                warn: m => logs.push(['warn', m]),
                error: m => logs.push(['error', m]),
            },
            timers,
            title: 'ble-gateway-radio-test',
            resolveHci: async () => 0,
            debug: () => false,
            onAds: list => ads.push(...list),
            onPush: () => undefined,
            onChange: () => undefined,
            ...options,
        });
        supervisors.push(sup);
        return sup;
    }

    // Remembers the pid of every child so the after hook can kill what a failed test left behind.
    function track(sup) {
        const pid = sup.status().pid;
        if (pid) {
            pids.add(pid);
        }
    }

    beforeEach(() => {
        logs = [];
        ads = [];
        pids = new Set();
    });

    afterEach(async () => {
        for (const sup of supervisors.splice(0)) {
            track(sup);
            await sup.stop();
        }
        for (const pid of pids) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                // already gone
            }
        }
        delete process.env.IOBROKER_BLE_GATEWAY_TEST_NOBLE;
    });

    it('kills a worker whose event loop is blocked and starts a new one', async () => {
        const sup = setup({ workerPath: BLOCKING_WORKER, timing: { heartbeatTimeoutMs: 1500, backoffMs: [100] } });
        await sup.start();
        await waitFor(() => sup.isReady(), 3000, 'ready');
        const oldPid = sup.status().pid;
        pids.add(oldPid);
        expect(await sup.request('gattRead', 'h.0', { connectionId: 'gatt1' })).to.equal('ok');
        const e = await sup.request('gattRead', 'h.0', { connectionId: 'gatt1', block: true }).then(
            () => null,
            err => err,
        );
        expect(e && e.code).to.equal('RADIO_RESTART');
        await waitFor(() => sup.isReady() && sup.status().pid !== oldPid, 5000, 'new worker');
        track(sup);
        expect(sup.status().lastRestart.reason).to.match(/no heartbeat/);
        expect(sup.status().restarts).to.equal(1);
        expect(() => process.kill(oldPid, 0)).to.throw();
        expect(await sup.request('gattRead', 'h.0', { connectionId: 'gatt1' })).to.equal('ok');
    });

    it("starts the worker without the parent's debug flags", async () => {
        const sup = setup({ workerPath: BLOCKING_WORKER });
        await sup.start();
        await waitFor(() => sup.isReady(), 3000, 'ready');
        track(sup);
        const line = await waitFor(() => logs.find(l => l[0] === 'info' && l[1].startsWith('[')), 3000, 'execArgv');
        expect(JSON.parse(line[1])).to.deep.equal(['--max-old-space-size=128']);
    });

    it('drains the stderr of a noisy worker and logs only its first lines', async () => {
        const sup = setup({ workerPath: path.join(__dirname, '../fixtures/noisy-worker.js') });
        await sup.start();
        await waitFor(() => sup.isReady(), 3000, 'ready');
        track(sup);
        // a worker that is blocked on a full stderr pipe would not answer
        expect(await sup.request('gattRead', 'h.0', { connectionId: 'gatt1' })).to.equal('ok');
        await waitFor(() => logs.filter(l => l[0] === 'warn').length >= 20, 3000, 'the stderr lines');
        await new Promise(resolve => setTimeout(resolve, 200));
        const lines = logs.filter(l => l[0] === 'warn' && l[1].startsWith('Radio process stderr: '));
        expect(lines).to.have.length(20);
        for (const l of lines) {
            expect(l[1].length).to.be.at.most('Radio process stderr: '.length + 2000);
        }
        expect(sup.status().restarts).to.equal(0);
    });

    it('end to end with the real worker and fake noble', async () => {
        process.env.IOBROKER_BLE_GATEWAY_TEST_NOBLE = FAKE_NOBLE;
        const sup = setup();
        await sup.start();
        expect(await sup.setFilters([{}])).to.equal(true);
        track(sup);
        await waitFor(() => ads.some(a => a.address === 'aa:bb:cc:dd:ee:01'), 1000, 'advertisement');
        const result = await sup.request('gattConnect', 'h.0', { address: 'aa:bb:cc:dd:ee:01' });
        expect(result.connectionId).to.be.a('string');
        await waitFor(() => sup.connections().length === 1, 1000, 'connection list');
        expect(sup.hasOwner('h.0')).to.equal(true);
        const pid = sup.status().pid;
        await sup.stop();
        await waitFor(() => {
            try {
                process.kill(pid, 0);
                return false;
            } catch {
                return true;
            }
        }, 3000, 'the worker to end');
        expect(sup.status().state).to.equal('stopped');
    });
    it('a worker with a blocked event loop does not outlive the adapter process', async () => {
        const parent = spawn(process.execPath, [path.join(__dirname, '../fixtures/exit-parent.js')], {
            stdio: ['ignore', 'pipe', 'inherit'],
        });
        let out = '';
        parent.stdout.on('data', d => {
            out += d;
        });
        const exited = new Promise(resolve => parent.on('exit', resolve));
        const pid = Number(
            (await waitFor(() => /CHILD (\d+)/.exec(out), 5000, 'the pid of the radio process'))[1],
        );
        pids.add(pid);
        await exited;
        // The adapter process is gone; its radio process must be gone with it, with no help of its own event loop.
        await waitFor(() => {
            try {
                process.kill(pid, 0);
                return false;
            } catch {
                return true;
            }
        }, 2000, 'the radio process to end');
    });
});
