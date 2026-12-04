// The radio worker as a real child process, with the fake noble.
const { expect } = require('chai');
const path = require('node:path');
const { fork } = require('node:child_process');

const WORKER = path.join(__dirname, '../../build/lib/radio-worker.js');
const FAKE_NOBLE = path.join(__dirname, '../helpers/fake-noble.js');

describe('radio-worker', function () {
    this.timeout(15000);
    const children = [];

    function start(nobleModule = FAKE_NOBLE) {
        const child = fork(WORKER, [], {
            env: { ...process.env, IOBROKER_BLE_GATEWAY_TEST_NOBLE: nobleModule },
            silent: true,
        });
        const messages = [];
        child.on('message', m => messages.push(m));
        child.on('error', () => undefined);
        const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
        children.push(child);
        return { child, messages, exited };
    }

    async function waitFor(cond, ms, what) {
        const end = Date.now() + ms;
        for (;;) {
            const v = cond();
            if (v) {
                return v;
            }
            if (Date.now() > end) {
                throw new Error(`timed out waiting for ${what}`);
            }
            await new Promise(r => setTimeout(r, 10));
        }
    }

    const INIT = { t: 'init', hciId: 0, debug: false, title: 'ble-gateway-radio-test' };

    afterEach(() => {
        for (const c of children.splice(0)) {
            if (c.exitCode === null && c.signalCode === null) {
                c.kill('SIGKILL');
            }
        }
    });

    it('sends heartbeats and reports poweredOn after init', async () => {
        const w = start();
        w.child.send(INIT);
        await waitFor(() => w.messages.find(m => m.t === 'state' && m.powerState === 'poweredOn'), 1500, 'state');
        const hb = await waitFor(() => w.messages.find(m => m.t === 'hb'), 1500, 'heartbeat');
        expect(hb.lagMs).to.be.a('number');
    });

    it('answers requests and streams advertisements', async () => {
        const w = start();
        w.child.send(INIT);
        w.child.send({ t: 'req', id: 1, method: 'setFilters', owner: 'h.0', payload: { filters: [{}] } });
        const res = await waitFor(() => w.messages.find(m => m.t === 'res' && m.id === 1), 3000, 'response');
        expect(res.error).to.equal(undefined);
        expect(res.result.scanning).to.equal(true);
        const ads = await waitFor(
            () => w.messages.find(m => m.t === 'ads' && m.ads.some(a => a.address === 'aa:bb:cc:dd:ee:01')),
            1000,
            'advertisements',
        );
        expect(ads.ads.length).to.be.greaterThan(0);
    });

    it('a request before init fails with RADIO_UNAVAILABLE', async () => {
        const w = start();
        w.child.send({ t: 'req', id: 7, method: 'setFilters', owner: 'h.0', payload: { filters: [] } });
        const res = await waitFor(() => w.messages.find(m => m.t === 'res' && m.id === 7), 2000, 'response');
        expect(res.error.code).to.equal('RADIO_UNAVAILABLE');
        expect(res.error.error).to.equal('Bluetooth radio not initialised');
    });

    it('exits when the parent disconnects', async () => {
        const w = start();
        w.child.send(INIT);
        await waitFor(() => w.messages.find(m => m.t === 'state'), 1500, 'state');
        w.child.disconnect();
        const r = await Promise.race([w.exited, new Promise(res => setTimeout(() => res('timeout'), 2000))]);
        expect(r).to.not.equal('timeout');
        expect(r.code).to.equal(0);
    });

    it('shutdown exits cleanly', async () => {
        const w = start();
        w.child.send(INIT);
        w.child.send({ t: 'req', id: 1, method: 'setFilters', owner: 'h.0', payload: { filters: [{}] } });
        await waitFor(() => w.messages.find(m => m.t === 'res' && m.id === 1), 3000, 'response');
        w.child.send({ t: 'shutdown' });
        const r = await Promise.race([w.exited, new Promise(res => setTimeout(() => res('timeout'), 3000))]);
        expect(r).to.not.equal('timeout');
        expect(r.code).to.equal(0);
    });

    it('a noble that cannot be loaded: sends a log error and exits with code 1', async () => {
        const w = start(path.join(__dirname, '../helpers/throwing-noble.js'));
        w.child.send(INIT);
        const r = await Promise.race([w.exited, new Promise(res => setTimeout(() => res('timeout'), 3000))]);
        expect(r).to.not.equal('timeout');
        expect(r.code).to.equal(1);
        const log = w.messages.find(m => m.t === 'log' && m.level === 'error');
        expect(log).to.not.equal(undefined);
        expect(log.msg).to.match(/Radio process cannot start: .*noble cannot be loaded/);
    });

    it('shutdown exits 0 within 3 s although the scan stop never settles', async () => {
        const w = start(path.join(__dirname, '../helpers/hanging-noble.js'));
        w.child.send(INIT);
        w.child.send({ t: 'req', id: 1, method: 'setFilters', owner: 'h.0', payload: { filters: [{}] } });
        await waitFor(() => w.messages.find(m => m.t === 'res' && m.id === 1), 3000, 'response');
        const t0 = Date.now();
        w.child.send({ t: 'shutdown' });
        const r = await Promise.race([w.exited, new Promise(res => setTimeout(() => res('timeout'), 3000))]);
        expect(r).to.not.equal('timeout');
        expect(r.code).to.equal(0);
        expect(Date.now() - t0).to.be.lessThan(3000);
    });
});
