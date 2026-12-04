// BleScanner against a simulated noble.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const { BleScanner, DEFAULT_SCAN_TIMING } = require('../../build/lib/scanner');

const TIMING = { opTimeoutMs: 50, retryDelaysMs: [20, 40, 60], externalStopDebounceMs: 80 };

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise(() => undefined);

function makeNoble() {
    const noble = new EventEmitter();
    noble.state = 'poweredOn';
    noble.startCalls = 0;
    noble.stopCalls = 0;
    noble.startArgs = null;
    noble.startImpl = () => Promise.resolve();
    // A real noble reports every stop, also our own, with a scanStop event, and resolves the
    // stop when it emits it (a once-listener behind ours).
    noble.stopImpl = () => {
        noble.emit('scanStop');
        return Promise.resolve();
    };
    noble.startScanningAsync = (...args) => {
        noble.startCalls++;
        noble.startArgs = args;
        return noble.startImpl();
    };
    noble.stopScanningAsync = () => {
        noble.stopCalls++;
        return noble.stopImpl();
    };
    return noble;
}

function makeLog() {
    const log = { info: [], warn: [], error: [], debug: [] };
    return {
        logs: log,
        info: m => log.info.push(m),
        warn: m => log.warn.push(m),
        error: m => log.error.push(m),
        debug: m => log.debug.push(m),
    };
}

const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: t => clearTimeout(t),
    delay: ms => sleep(ms),
};

function setup(options = {}) {
    const noble = makeNoble();
    const log = makeLog();
    const failed = [];
    const scanner = new BleScanner(noble, log, timers, {
        timing: TIMING,
        onScanFailed: reason => failed.push(reason),
        ...options,
    });
    return { noble, log, logs: log.logs, scanner, failed };
}

const noop = () => undefined;

async function rejection(promise) {
    try {
        await promise;
    } catch (e) {
        return e;
    }
    throw new Error('expected a rejection');
}

describe('BleScanner', () => {
    const scanners = [];
    afterEach(async () => {
        // Cancel pending retry and debounce timers of the test.
        for (const s of scanners.splice(0)) {
            await s.stop().catch(noop);
        }
    });
    function make(options) {
        const ctx = setup(options);
        scanners.push(ctx.scanner);
        return ctx;
    }

    it('has the documented default timing', () => {
        expect(DEFAULT_SCAN_TIMING).to.deep.equal({
            opTimeoutMs: 5000,
            retryDelaysMs: [2000, 5000, 10000],
            externalStopDebounceMs: 2000,
        });
    });

    it('starts once and logs "BLE scan started" once', async () => {
        const { noble, logs, scanner } = make();
        await scanner.start(noop);
        await scanner.start(noop);
        expect(noble.startCalls).to.equal(1);
        expect(noble.startArgs).to.deep.equal([[], true]);
        expect(logs.info).to.deep.equal(['BLE scan started']);
        expect(scanner.isScanning()).to.equal(true);
    });

    it('a start that never settles fails after opTimeoutMs and resets noble with one stop', async () => {
        const { noble, scanner } = make();
        noble.startImpl = never;
        const error = await rejection(scanner.start(noop));
        expect(error.message).to.match(/BLE scan start timed out after 50 ms/);
        expect(noble.stopCalls).to.equal(1);
        expect(scanner.isScanning()).to.equal(false);
    });

    it('retries after the configured delays and recovers', async () => {
        const { noble, logs, scanner, failed } = make();
        let n = 0;
        noble.startImpl = () => (++n <= 2 ? Promise.reject(new Error('Command Disallowed (0xc)')) : Promise.resolve());
        const error = await rejection(scanner.start(noop));
        expect(error.message).to.equal('Command Disallowed (0xc)');
        await sleep(300);
        expect(scanner.isScanning()).to.equal(true);
        expect(noble.startCalls).to.equal(3);
        expect(logs.warn).to.deep.equal([]);
        expect(failed).to.deep.equal([]);
        expect(logs.info).to.deep.equal(['BLE scan started']);
    });

    it('reports once when the scan cannot be started', async () => {
        const { noble, logs, scanner, failed } = make();
        noble.startImpl = () => Promise.reject(new Error('Command Disallowed (0xc)'));
        await rejection(scanner.start(noop));
        await sleep(500);
        expect(noble.startCalls).to.equal(4);
        expect(failed).to.have.length(1);
        expect(failed[0]).to.contain('Command Disallowed (0xc)');
        expect(logs.warn).to.have.length(1);
        await sleep(200);
        expect(noble.startCalls).to.equal(4);
        expect(failed).to.have.length(1);
    });

    it('stop() cancels pending retries and resets the failure counter', async () => {
        const { noble, scanner, failed } = make();
        noble.startImpl = () => Promise.reject(new Error('Command Disallowed (0xc)'));
        await rejection(scanner.start(noop));
        await scanner.stop();
        await sleep(200);
        expect(noble.startCalls).to.equal(1);
        expect(failed).to.deep.equal([]);
        // A new start() begins the series again.
        await rejection(scanner.start(noop));
        await sleep(500);
        expect(noble.startCalls).to.equal(1 + 4);
        expect(failed).to.have.length(1);
    });

    it('an external scanStop is only noted and restarted after the debounce', async () => {
        const { noble, logs, scanner } = make();
        await scanner.start(noop);
        noble.emit('scanStop');
        expect(scanner.isScanning()).to.equal(false);
        await sleep(40);
        expect(noble.startCalls).to.equal(1);
        await sleep(160);
        expect(noble.startCalls).to.equal(2);
        expect(scanner.isScanning()).to.equal(true);
        expect(logs.info).to.deep.equal(['BLE scan started']);
    });

    it('repeated external stops restart once, after the last one', async () => {
        const { noble, scanner } = make({ timing: { ...TIMING, externalStopDebounceMs: 200 } });
        await scanner.start(noop);
        noble.emit('scanStop'); // 0 ms
        await sleep(100);
        noble.emit('scanStop'); // 100 ms
        await sleep(80);
        noble.emit('scanStop'); // 180 ms
        await sleep(150); // 330 ms: past the first debounce (200), before the last one (380)
        expect(noble.startCalls).to.equal(1);
        await sleep(270); // 600 ms
        expect(noble.startCalls).to.equal(2);
    });

    it('silentMs counts a wanted scan that the stack keeps stopping', async () => {
        const { noble, scanner } = make();
        await scanner.start(noop);
        for (let i = 0; i < 8; i++) {
            noble.emit('scanStop'); // every 40 ms, debounce 80 ms: never restarted
            await sleep(40);
        }
        expect(scanner.isScanning()).to.equal(false);
        expect(scanner.silentMs()).to.be.at.least(250);
    });

    it('silentMs counts a scan that cannot be started', async () => {
        const { noble, scanner } = make();
        noble.startImpl = () => Promise.reject(new Error('refused'));
        await rejection(scanner.start(noop));
        await sleep(300); // all retries (20 + 40 + 60 ms) have failed
        const first = scanner.silentMs();
        expect(first).to.be.greaterThan(0);
        await sleep(50);
        expect(scanner.silentMs()).to.be.greaterThan(first);
    });

    it('silentMs is 0 while stopped or suspended', async () => {
        const { noble, scanner } = make();
        expect(scanner.silentMs()).to.equal(0);
        await scanner.start(noop);
        noble.emit('scanStop');
        await sleep(20);
        expect(scanner.silentMs()).to.be.greaterThan(0);
        await scanner.suspend();
        await sleep(20);
        expect(scanner.silentMs()).to.equal(0);
        await scanner.resume();
        await scanner.stop();
        noble.emit('scanStop');
        await sleep(20);
        expect(scanner.silentMs()).to.equal(0);
    });

    it('no restart while suspended', async () => {
        const { noble, scanner } = make();
        await scanner.start(noop);
        noble.emit('scanStop');
        await scanner.suspend();
        await sleep(200);
        expect(noble.startCalls).to.equal(1);
        expect(scanner.isScanning()).to.equal(false);
        await scanner.resume();
        expect(noble.startCalls).to.equal(2);
        expect(scanner.isScanning()).to.equal(true);
    });

    it('stop logs "BLE scan stopped" at info; suspend and resume only at debug', async () => {
        const { logs, scanner } = make();
        await scanner.start(noop);
        await scanner.suspend();
        await scanner.resume();
        expect(logs.info).to.deep.equal(['BLE scan started']);
        expect(logs.debug).to.include('BLE scan paused');
        expect(logs.debug).to.include('BLE scan resumed');
        await scanner.stop();
        expect(logs.info).to.deep.equal(['BLE scan started', 'BLE scan stopped']);
        expect(scanner.isScanning()).to.equal(false);
        await scanner.stop();
        expect(logs.info).to.have.length(2);
        // A new start() announces itself again.
        await scanner.start(noop);
        expect(logs.info).to.deep.equal(['BLE scan started', 'BLE scan stopped', 'BLE scan started']);
    });

    it('a stop that never settles still resolves after opTimeoutMs', async () => {
        const { noble, scanner } = make();
        await scanner.start(noop);
        noble.stopImpl = never;
        const t0 = Date.now();
        await scanner.stop();
        expect(Date.now() - t0).to.be.below(150);
        expect(scanner.isScanning()).to.equal(false);
    });

    it('not powered on: fails without retries', async () => {
        const { noble, scanner, failed } = make();
        noble.state = 'poweredOff';
        const error = await rejection(scanner.start(noop));
        expect(error.code).to.equal('RADIO_UNAVAILABLE');
        expect(error.message).to.equal('Bluetooth adapter not powered on (state=poweredOff)');
        await sleep(200);
        expect(noble.startCalls).to.equal(0);
        expect(failed).to.deep.equal([]);
        noble.state = 'poweredOn';
        noble.emit('stateChange', 'poweredOn');
        await sleep(30);
        expect(noble.startCalls).to.equal(1);
        expect(scanner.isScanning()).to.equal(true);
    });

    it('onChange fires when scanning flips', async () => {
        const seen = [];
        let ref = null;
        const { scanner } = make({ onChange: () => seen.push(ref.isScanning()) });
        ref = scanner;
        await scanner.start(noop);
        await scanner.suspend();
        await scanner.resume();
        await scanner.stop();
        expect(seen).to.deep.equal([true, false, true, false]);
    });

    it('delivers normalised advertisements to the handler', async () => {
        const { noble, scanner } = make();
        const seen = [];
        await scanner.start(adv => seen.push(adv));
        noble.emit('discover', {
            address: 'AA:BB:CC:DD:EE:FF',
            addressType: 'public',
            rssi: -60,
            advertisement: { localName: 'x', manufacturerData: Buffer.from('0102', 'hex') },
        });
        expect(seen).to.have.length(1);
        expect(seen[0].address).to.equal('aa:bb:cc:dd:ee:ff');
        expect(seen[0].rssi).to.equal(-60);
    });

    it('does not let a malformed peripheral escape into noble, and logs it at debug at most once a minute', async () => {
        const { noble, scanner, logs } = make();
        const seen = [];
        await scanner.start(adv => seen.push(adv));
        const bad = { address: 'aa:bb:cc:dd:ee:ff', advertisement: { serviceData: [null] } };
        expect(() => noble.emit('discover', bad)).to.not.throw();
        expect(() => noble.emit('discover', bad)).to.not.throw();
        const lines = logs.debug.filter(m => /unusable peripheral/.test(m));
        expect(lines).to.have.length(1);
        // later advertisements still arrive
        noble.emit('discover', { address: 'aa:bb:cc:dd:ee:ff', rssi: -50, advertisement: {} });
        expect(seen).to.have.length(1);
    });

    it('a null serviceData entry does not make noble.emit throw', async () => {
        const { noble, scanner } = make();
        await scanner.start(noop);
        const bad = { address: 'aa:bb:cc:dd:ee:ff', advertisement: { serviceData: [null] } };
        expect(() => noble.emit('discover', bad)).to.not.throw();
    });

    it('an exception of the advertisement callback does not reach noble and is counted', async () => {
        const { noble, scanner, logs } = make();
        await scanner.start(() => {
            throw new Error('boom');
        });
        const ad = { address: 'aa:bb:cc:dd:ee:ff', rssi: -50, advertisement: {} };
        expect(() => noble.emit('discover', ad)).to.not.throw();
        expect(() => noble.emit('discover', ad)).to.not.throw();
        const notes = logs.debug.filter(m => /unusable peripheral/.test(m));
        expect(notes).to.have.length(1);
        expect(notes[0]).to.contain('(1 since the last note)');
    });

    it('the error note is repeated after 60 s with the number of errors in between', async () => {
        const { noble, scanner, logs } = make();
        await scanner.start(() => {
            throw new Error('boom');
        });
        const ad = { address: 'aa:bb:cc:dd:ee:ff', rssi: -50, advertisement: {} };
        const realNow = Date.now;
        try {
            noble.emit('discover', ad);
            noble.emit('discover', ad);
            noble.emit('discover', ad);
            const later = realNow() + 61000;
            Date.now = () => later;
            noble.emit('discover', ad);
        } finally {
            Date.now = realNow;
        }
        const notes = logs.debug.filter(m => /unusable peripheral/.test(m));
        expect(notes).to.have.length(2);
        expect(notes[1]).to.contain('(3 since the last note)');
    });

    it('poweredOff while scanning makes silentMs positive; poweredOn and a successful start bring it back to 0', async () => {
        const { noble, scanner } = make();
        await scanner.start(noop);
        noble.state = 'poweredOff';
        noble.emit('stateChange', 'poweredOff');
        await sleep(150);
        expect(scanner.isScanning()).to.equal(false);
        expect(scanner.silentMs()).to.be.at.least(100);
        noble.state = 'poweredOn';
        noble.emit('stateChange', 'poweredOn');
        await sleep(40);
        expect(scanner.isScanning()).to.equal(true);
        expect(scanner.silentMs()).to.be.lessThan(100);
    });

    it('after all retries failed, stop() makes silentMs 0', async () => {
        const { noble, scanner } = make();
        noble.startImpl = () => Promise.reject(new Error('refused'));
        await rejection(scanner.start(noop));
        await sleep(300);
        expect(scanner.silentMs()).to.be.greaterThan(0);
        await scanner.stop();
        expect(scanner.silentMs()).to.equal(0);
    });
    describe('a controller that was reset behind noble', () => {
        // noble's HCI bindings keep their scan flags over a power loss and then answer a start from the stale flag.
        function latching() {
            const ctx = make();
            const { noble } = ctx;
            ctx.latched = false;
            ctx.hardware = false; // what the controller really does
            noble.startImpl = () => {
                if (!ctx.latched) {
                    ctx.latched = true;
                    ctx.hardware = true;
                }
                return Promise.resolve();
            };
            const stop = noble.stopImpl;
            noble.stopImpl = () => {
                ctx.latched = false;
                ctx.hardware = false;
                return stop();
            };
            ctx.powerCycle = async () => {
                noble.state = 'poweredOff';
                noble.emit('stateChange', 'poweredOff');
                await sleep(10);
                ctx.hardware = false; // the controller was reset
                noble.state = 'poweredOn';
                noble.emit('stateChange', 'poweredOn');
                await sleep(60);
            };
            return ctx;
        }

        it('is made to scan again after a power loss', async () => {
            const ctx = latching();
            await ctx.scanner.start(noop);
            expect(ctx.hardware).to.equal(true);
            await ctx.powerCycle();
            expect(ctx.scanner.isScanning()).to.equal(true);
            expect(ctx.hardware).to.equal(true);
        });

        it('does not reset noble when the controller never went away', async () => {
            const ctx = latching();
            await ctx.scanner.start(noop);
            await ctx.scanner.restart();
            expect(ctx.noble.stopCalls).to.equal(1);
        });

        it('a start that completes while the controller is gone is not a running scan', async () => {
            const ctx = latching();
            let finish;
            ctx.noble.startImpl = () =>
                new Promise(resolve => {
                    finish = resolve;
                });
            const started = ctx.scanner.start(noop);
            await sleep(5);
            ctx.noble.state = 'poweredOff';
            ctx.noble.emit('stateChange', 'poweredOff');
            finish();
            await started.catch(noop);
            expect(ctx.scanner.isScanning()).to.equal(false);
        });
    });
});
