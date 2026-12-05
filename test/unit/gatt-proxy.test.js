// GattProxy against a simulated noble peripheral.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const { GattProxy } = require('../../build/lib/gatt-proxy');
const { normalizeUuid } = require('../../build/lib/uuid');

const ADDRESS = 'aa:bb:cc:dd:ee:ff';
const OWNER = 'test.0';

function makeDescriptor(uuid, value) {
    const d = { uuid, value: Buffer.from(value, 'hex'), writes: [] };
    d.readValueAsync = async () => d.value;
    d.writeValueAsync = async data => {
        d.writes.push(data.toString('hex'));
    };
    return d;
}

function makeCharacteristic() {
    const ch = new EventEmitter();
    ch.uuid = 'fff1';
    ch._serviceUuid = 'fff0';
    ch.properties = ['read', 'write', 'writeWithoutResponse', 'notify'];
    ch.calls = [];
    ch.writeResult = () => Promise.resolve();
    ch.writeAsync = (data, withoutResponse) => {
        ch.calls.push(['write', data.toString('hex'), withoutResponse]);
        return ch.writeResult();
    };
    ch.readAsync = async () => Buffer.from('2a', 'hex');
    ch.subscribeAsync = async () => ch.calls.push(['subscribe']);
    ch.unsubscribeAsync = async () => ch.calls.push(['unsubscribe']);
    ch.descriptorList = [makeDescriptor('2902', '0000'), makeDescriptor('101', 'abcd')];
    ch.discoverDescriptorsAsync = async () => {
        ch.calls.push(['discoverDescriptors']);
        return ch.descriptorList;
    };
    return ch;
}

function makePeripheral(linkMtu = 247) {
    const p = new EventEmitter();
    p.id = 'aabbccddeeff';
    p.state = 'disconnected';
    p.connectOptions = [];
    p.ch = makeCharacteristic();
    // noble's HCI Gatt instance of the link
    p.gatt = new EventEmitter();
    p.gatt._mtu = linkMtu;
    p.gatt._characteristics = { fff0: { fff1: { startHandle: 0x0f, valueHandle: 0x10, endHandle: 0x12 } } };
    p._noble = { _bindings: { _gatts: { [p.id]: p.gatt } } };
    p.connectAsync = async options => {
        p.connectOptions.push(options);
        p.state = 'connected';
    };
    p.discoverAllServicesAndCharacteristicsAsync = async () => ({ characteristics: [p.ch] });
    p.disconnectAsync = async () => {
        p.state = 'disconnected';
    };
    return p;
}

// Stands in for the adapter's setTimeout/clearTimeout/delay.
const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: timer => clearTimeout(timer),
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

function makeProxy(peripheral, hostExtra = {}, timing = {}) {
    const sent = [];
    const host = {
        log: { info() {}, warn() {}, error() {}, debug() {} },
        timers,
        findPeripheral: async () => peripheral,
        suspendScan: async () => {},
        resumeScan: async () => {},
        send: (instance, command, message) => sent.push({ instance, command, message }),
        onChange: () => {},
        ...hostExtra,
    };
    const proxy = new GattProxy(host, { settleMs: 0, releaseDelayMs: 0, maxHoldMs: 0, ...timing });
    return { proxy, sent, host };
}

async function rejection(promise) {
    try {
        await promise;
    } catch (e) {
        return e;
    }
    return undefined;
}

describe('GATT proxy', () => {
    let peripheral;
    let proxy;
    let sent;

    beforeEach(() => {
        peripheral = makePeripheral();
        ({ proxy, sent } = makeProxy(peripheral));
    });

    afterEach(async () => {
        await proxy.disconnectAll();
    });

    describe('busy addresses', () => {
        it('holds the address while a connect is in progress and while the connection is open', async () => {
            expect([...proxy.busyAddresses()]).to.deep.equal([]);
            let finish;
            peripheral.connectAsync = () =>
                new Promise(resolve => {
                    finish = () => {
                        peripheral.state = 'connected';
                        resolve();
                    };
                });
            const connecting = proxy.connect(OWNER, { address: ADDRESS });
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(typeof finish).to.equal('function');
            expect([...proxy.busyAddresses()]).to.deep.equal([ADDRESS]);
            finish();
            const { connectionId } = await connecting;
            expect([...proxy.busyAddresses()]).to.deep.equal([ADDRESS]);
            await proxy.disconnect(OWNER, connectionId);
            expect([...proxy.busyAddresses()]).to.deep.equal([]);
        });

        it('lets the address go when the connect fails', async () => {
            peripheral.connectAsync = async () => {
                throw new Error('connect failed');
            };
            expect(await rejection(proxy.connect(OWNER, { address: ADDRESS }))).to.be.an('error');
            expect([...proxy.busyAddresses()]).to.deep.equal([]);
        });
    });

    describe('a link that is lost during the service discovery', () => {
        it('answers at once and sends no disconnect for a link that is gone', async () => {
            // noble has set the state and forgotten the connection handle, so a disconnect would hang
            // (and, with an undefined handle, address handle 0 of the controller).
            peripheral.discoverAllServicesAndCharacteristicsAsync = async () => {
                peripheral.state = 'disconnected';
                throw new Error('Disconnected 8');
            };
            let disconnects = 0;
            peripheral.disconnectAsync = () => {
                disconnects++;
                return new Promise(() => undefined);
            };
            const t0 = Date.now();
            const e = await rejection(proxy.connect(OWNER, { address: ADDRESS }));
            expect(e.code).to.equal('LINK_FAILED');
            expect(e.message).to.equal('Disconnected 8');
            expect(Date.now() - t0).to.be.below(500);
            expect(disconnects).to.equal(0);
        });

        it('still disconnects a link that is up after another failure of the discovery', async () => {
            peripheral.discoverAllServicesAndCharacteristicsAsync = async () => {
                throw new Error('discovery failed');
            };
            let disconnects = 0;
            peripheral.disconnectAsync = async () => {
                disconnects++;
                peripheral.state = 'disconnected';
            };
            await rejection(proxy.connect(OWNER, { address: ADDRESS }));
            expect(disconnects).to.equal(1);
        });
    });

    describe('MTU', () => {
        it('reports the MTU of the link and requests noble’s default without `mtu`', async () => {
            const r = await proxy.connect(OWNER, { address: ADDRESS });
            expect(r.mtu).to.equal(247);
            expect(peripheral.connectOptions).to.deep.equal([undefined]);
        });

        it('requests the given MTU, limited to 23…517', async () => {
            await proxy.connect(OWNER, { address: ADDRESS, mtu: 333 });
            await proxy.disconnectAll();
            await proxy.connect(OWNER, { address: ADDRESS, mtu: 1000 });
            await proxy.disconnectAll();
            await proxy.connect(OWNER, { address: ADDRESS, mtu: '10' });
            expect(peripheral.connectOptions).to.deep.equal([{ mtu: 333 }, { mtu: 517 }, { mtu: 23 }]);
        });

        it('rejects an invalid MTU', async () => {
            let error;
            try {
                await proxy.connect(OWNER, { address: ADDRESS, mtu: 'abc' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.match(/Invalid mtu/);
        });

        it('falls back to 23 when noble does not expose the MTU', async () => {
            peripheral._noble = undefined;
            const r = await proxy.connect(OWNER, { address: ADDRESS });
            expect(r.mtu).to.equal(23);
        });

        it('refuses a write without response that does not fit into the MTU', async () => {
            peripheral.gatt._mtu = 23;
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            const base = { connectionId, characteristic: 'fff1', withoutResponse: true };
            await proxy.write(OWNER, { ...base, data: '00'.repeat(20) });
            let error;
            try {
                await proxy.write(OWNER, { ...base, data: '00'.repeat(21) });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.match(/21 bytes do not fit .* max\. 20 bytes/);
            // a write request of that size becomes a long write
            await proxy.write(OWNER, { ...base, withoutResponse: false, data: '00'.repeat(21) });
            expect(peripheral.ch.calls.filter(c => c[0] === 'write')).to.have.length(2);
        });
    });

    describe('ATT errors', () => {
        it('fail the operation at once', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.writeResult = () => {
                setImmediate(() =>
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x12, handle: 0x10, code: 0x0d }),
                );
                return new Promise(() => {}); // noble never reports the failed write
            };
            const started = Date.now();
            let error;
            try {
                await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('ATT error 0x0d (invalid attribute value length) on fff1');
            expect(error.code).to.equal('ATT_ERROR');
            expect(error.details.attError).to.equal(0x0d);
            expect(Date.now() - started).to.be.below(1000);
            expect(peripheral.gatt.listenerCount('attError')).to.equal(0);
        });

        it('of other characteristics are ignored', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.writeResult = () =>
                new Promise(resolve => {
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x12, handle: 0x40, code: 0x03 });
                    setImmediate(resolve);
                });
            await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
            expect(peripheral.gatt.listenerCount('attError')).to.equal(0);
        });
    });

    describe('passive subscribe', () => {
        it('forwards notifications without writing the CCCD', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1', passive: true });
            expect(peripheral.ch.calls).to.deep.equal([]);
            peripheral.ch.emit('data', Buffer.from('0102', 'hex'), true);
            peripheral.ch.emit('data', Buffer.from('ff', 'hex'), false); // a read response
            expect(sent.map(s => s.command)).to.deep.equal(['gattNotify']);
            expect(sent[0].message).to.include({ connectionId, service: 'fff0', characteristic: 'fff1', data: '0102' });

            await proxy.unsubscribe(OWNER, { connectionId, characteristic: 'fff1' });
            expect(peripheral.ch.calls).to.deep.equal([]);
            expect(peripheral.ch.listenerCount('data')).to.equal(0);
        });

        it('a characteristic without CCCD fails a normal subscribe, then works passively', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.subscribeAsync = () => {
                setImmediate(() =>
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x08, handle: 0x0f, code: 0x0a }),
                );
                return new Promise(() => {}); // noble never answers
            };
            let error;
            try {
                await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('ATT error 0x0a (attribute not found) on fff1');
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1', passive: true });
            peripheral.ch.emit('data', Buffer.from('01', 'hex'), true);
            expect(sent.filter(s => s.command === 'gattNotify')).to.have.length(1);
        });

        it('a normal subscribe writes the CCCD', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1' });
            await proxy.unsubscribe(OWNER, { connectionId, characteristic: 'fff1' });
            expect(peripheral.ch.calls).to.deep.equal([['subscribe'], ['unsubscribe']]);
        });
    });

    describe('descriptors', () => {
        it('lists, reads and writes descriptors (discovered once)', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            const base = { connectionId, characteristic: 'fff1' };
            expect(await proxy.descriptors(OWNER, base)).to.deep.equal(['2902', '0101']);
            expect(await proxy.readDescriptor(OWNER, { ...base, descriptor: '0101' })).to.equal('abcd');
            expect(
                await proxy.readDescriptor(OWNER, { ...base, descriptor: '00000101-0000-1000-8000-00805f9b34fb' }),
            ).to.equal('abcd');
            await proxy.writeDescriptor(OWNER, { ...base, descriptor: '2902', data: '0100' });
            expect(peripheral.ch.descriptorList[0].writes).to.deep.equal(['0100']);
            expect(peripheral.ch.calls.filter(c => c[0] === 'discoverDescriptors')).to.have.length(1);
        });

        it('reports an unknown descriptor', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            let error;
            try {
                await proxy.readDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '2904' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal(`Descriptor 2904 not found on fff1 of ${ADDRESS}`);
        });

        it('rejects data that is not HEX', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            let error;
            try {
                await proxy.writeDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '2902', data: 'x' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('data must be a HEX string');
        });
    });
});

describe('GATT proxy error codes', () => {
    const OTHER = 'other.0';
    let peripheral;
    let proxy;
    let sent;

    function setup(hostExtra = {}, timing = {}) {
        peripheral = makePeripheral();
        ({ proxy, sent } = makeProxy(peripheral, hostExtra, timing));
    }

    afterEach(async () => {
        await proxy.disconnectAll();
    });

    it('invalid address → INVALID_ARGUMENT, text unchanged', async () => {
        setup();
        const e = await rejection(proxy.connect(OWNER, { address: 'nope' }));
        expect(e.code).to.equal('INVALID_ARGUMENT');
        expect(e.message).to.equal('Invalid address "nope"');
    });

    it('invalid arguments → INVALID_ARGUMENT', async () => {
        setup();
        let e = await rejection(proxy.connect(OWNER, { address: ADDRESS, mtu: 'abc' }));
        expect(e.code).to.equal('INVALID_ARGUMENT');
        expect(e.message).to.match(/Invalid mtu/);
        const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
        e = await rejection(proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: 'x' }));
        expect(e.code).to.equal('INVALID_ARGUMENT');
        expect(e.message).to.equal('data must be a HEX string');
        e = await rejection(
            proxy.writeDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '2902', data: 'x' }),
        );
        expect(e.code).to.equal('INVALID_ARGUMENT');
        e = await rejection(proxy.readDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '' }));
        expect(e.code).to.equal('INVALID_ARGUMENT');
        expect(e.message).to.equal('descriptor is required');
        // the link MTU is 247: at most 244 bytes fit into a write without response
        const big = await rejection(
            proxy.write(OWNER, { connectionId, characteristic: 'fff1', withoutResponse: true, data: '00'.repeat(300) }),
        );
        expect(big.code).to.equal('INVALID_ARGUMENT');
        expect(big.message).to.match(/do not fit into a write without response/);
    });

    it('a failed link → LINK_FAILED with hciStatus and last RSSI, one attempt', async () => {
        setup({ lastRssi: () => ({ rssi: -86, ageMs: 1200 }) });
        let attempts = 0;
        peripheral.connectAsync = async () => {
            attempts++;
            throw new Error('Connection Failed to be Established (0x3e)');
        };
        const e = await rejection(proxy.connect(OWNER, { address: ADDRESS }));
        expect(e.code).to.equal('LINK_FAILED');
        expect(e.message).to.equal('Connection Failed to be Established (0x3e)');
        expect(e.details).to.deep.equal({ hciStatus: 0x3e, rssi: -86, rssiAgeMs: 1200 });
        expect(attempts).to.equal(1);
    });

    it('a failed link without a known RSSI has no RSSI details', async () => {
        setup({ lastRssi: () => undefined });
        peripheral.connectAsync = async () => {
            throw new Error('Connection Failed to be Established (0x3e)');
        };
        const e = await rejection(proxy.connect(OWNER, { address: ADDRESS }));
        expect(e.details).to.deep.equal({ hciStatus: 0x3e });
    });

    it('a device that is not seen → DEVICE_NOT_SEEN with last RSSI', async () => {
        setup({
            lastRssi: () => ({ rssi: -90, ageMs: 40000 }),
            findPeripheral: async () => {
                throw new Error(`${ADDRESS} not seen within 100 ms`);
            },
        });
        const e = await rejection(proxy.connect(OWNER, { address: ADDRESS }));
        expect(e.code).to.equal('DEVICE_NOT_SEEN');
        expect(e.message).to.equal(`${ADDRESS} not seen within 100 ms`);
        expect(e.details).to.deep.equal({ rssi: -90, rssiAgeMs: 40000 });
    });

    it('connect timeout → TIMEOUT and cancelConnect', async () => {
        setup({ lastRssi: () => ({ rssi: -70, ageMs: 10 }) });
        let cancelled = 0;
        peripheral.connectAsync = () => new Promise(() => {});
        peripheral.cancelConnect = () => {
            cancelled++;
        };
        const e = await rejection(proxy.connect(OWNER, { address: ADDRESS, connectTimeoutMs: 50 }));
        expect(e.code).to.equal('TIMEOUT');
        expect(e.message).to.equal(`Connect timeout for ${ADDRESS}`);
        expect(e.details).to.deep.equal({ rssi: -70, rssiAgeMs: 10 });
        expect(cancelled).to.equal(1);
    });

    it('parallel connect to the same device → BUSY', async () => {
        setup();
        peripheral.connectAsync = () => new Promise(resolve => setTimeout(resolve, 50));
        const first = proxy.connect(OWNER, { address: ADDRESS });
        const e = await rejection(proxy.connect(OWNER, { address: ADDRESS }));
        expect(e.code).to.equal('BUSY');
        expect(e.message).to.equal(`A connect to ${ADDRESS} is already in progress`);
        await first;
    });

    it('device connected by another owner → BUSY', async () => {
        setup();
        await proxy.connect(OWNER, { address: ADDRESS });
        const e = await rejection(proxy.connect(OTHER, { address: ADDRESS }));
        expect(e.code).to.equal('BUSY');
        expect(e.message).to.equal(`${ADDRESS} is already connected by ${OWNER}`);
    });

    it('unknown connection → NOT_FOUND; foreign connection → BUSY; unknown characteristic → NOT_FOUND', async () => {
        setup();
        const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
        let e = await rejection(proxy.read(OWNER, { connectionId: 'gatt99', characteristic: 'fff1' }));
        expect(e.code).to.equal('NOT_FOUND');
        expect(e.message).to.equal('Unknown or closed connection "gatt99"');
        e = await rejection(proxy.read(OTHER, { connectionId, characteristic: 'fff1' }));
        expect(e.code).to.equal('BUSY');
        expect(e.message).to.equal(`Connection ${connectionId} belongs to ${OWNER}`);
        e = await rejection(proxy.read(OWNER, { connectionId, characteristic: 'abcd' }));
        expect(e.code).to.equal('NOT_FOUND');
        expect(e.message).to.equal(`Characteristic abcd not found on ${ADDRESS}`);
        e = await rejection(proxy.readDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '2904' }));
        expect(e.code).to.equal('NOT_FOUND');
        e = await rejection(proxy.disconnect(OTHER, connectionId));
        expect(e.code).to.equal('BUSY');
    });

    it('an ATT operation timeout closes the link and reports it once', async () => {
        setup({}, { opTimeoutMs: 50 });
        let disconnects = 0;
        peripheral.disconnectAsync = async () => {
            disconnects++;
            peripheral.state = 'disconnected';
        };
        const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
        expect(connectionId).to.equal('gatt1');
        peripheral.ch.readAsync = () => new Promise(() => {});
        const base = { connectionId, service: 'fff0', characteristic: 'fff1' };
        // a second operation queued behind the stuck one
        const stuck = proxy.read(OWNER, base);
        const queued = proxy.read(OWNER, base);
        const e = await rejection(stuck);
        expect(e.code).to.equal('TIMEOUT');
        expect(e.message).to.equal('Read timeout on fff0/fff1');
        const q = await rejection(queued);
        expect(q.code).to.equal('NOT_FOUND');
        expect(q.message).to.equal(`Connection ${connectionId} was closed`);
        expect(sent.filter(s => s.command === 'gattDisconnected')).to.have.length(1);
        expect(sent.find(s => s.command === 'gattDisconnected')).to.deep.equal({
            instance: OWNER,
            command: 'gattDisconnected',
            message: { connectionId: 'gatt1', address: ADDRESS, reason: 'ATT timeout' },
        });
        expect(disconnects).to.equal(1);
        expect(proxy.list()).to.deep.equal([]);
        peripheral.emit('disconnect', 0x13);
        expect(sent.filter(s => s.command === 'gattDisconnected')).to.have.length(1);
        const next = await rejection(proxy.read(OWNER, base));
        expect(next.code).to.equal('NOT_FOUND');
    });

    it('a write or subscribe timeout closes the link as well', async () => {
        setup({}, { opTimeoutMs: 50 });
        const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
        peripheral.ch.subscribeAsync = () => new Promise(() => {});
        const e = await rejection(proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1' }));
        expect(e.code).to.equal('TIMEOUT');
        expect(e.message).to.equal('Subscribe timeout on fff1');
        expect(proxy.list()).to.deep.equal([]);
        expect(sent.map(s => s.message.reason)).to.deep.equal(['ATT timeout']);
    });

    it('ATT error → ATT_ERROR with attError and the link stays open', async () => {
        setup();
        const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
        peripheral.ch.writeResult = () => {
            setImmediate(() => peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x12, handle: 0x10, code: 0x03 }));
            return new Promise(() => {});
        };
        const e = await rejection(proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' }));
        expect(e.code).to.equal('ATT_ERROR');
        expect(e.details).to.deep.equal({ attError: 0x03 });
        expect(proxy.list()).to.have.length(1);
        expect(sent).to.deep.equal([]);
    });

    it('onConnectAttempt brackets the link setup', async () => {
        const calls = [];
        setup({ onConnectAttempt: address => calls.push(address) });
        await proxy.connect(OWNER, { address: ADDRESS });
        expect(calls).to.deep.equal([ADDRESS, null]);
        await proxy.disconnectAll();
        peripheral.connectAsync = async () => {
            throw new Error('Connection Failed to be Established (0x3e)');
        };
        await rejection(proxy.connect(OWNER, { address: ADDRESS }));
        expect(calls).to.deep.equal([ADDRESS, null, ADDRESS, null]);
    });

    it('a connect that completes after its owner was dropped is closed again', async () => {
        setup();
        let disconnects = 0;
        peripheral.connectAsync = () =>
            new Promise(resolve =>
                setTimeout(() => {
                    peripheral.state = 'connected';
                    resolve();
                }, 50),
            );
        peripheral.disconnectAsync = async () => {
            disconnects++;
            peripheral.state = 'disconnected';
        };
        const pending = proxy.connect(OWNER, { address: ADDRESS });
        await timers.delay(10);
        await proxy.dropOwner(OWNER);
        const e = await rejection(pending);
        expect(e.code).to.equal('NOT_FOUND');
        expect(e.message).to.match(/^Connection gatt\d+ was closed$/);
        expect(disconnects).to.equal(1);
        expect(proxy.list()).to.deep.equal([]);
        expect(sent.filter(s => s.command === 'gattDisconnected')).to.deep.equal([]);
    });

    it('a queued connect of a dropped owner never calls connectAsync', async () => {
        const second = makePeripheral();
        setup({ findPeripheral: async address => (address === ADDRESS ? peripheral : second) });
        let attempts = 0;
        second.connectAsync = () => {
            attempts += 100;
            return Promise.resolve();
        };
        peripheral.connectAsync = () => {
            attempts++;
            return new Promise(resolve =>
                setTimeout(() => {
                    peripheral.state = 'connected';
                    resolve();
                }, 60),
            );
        };
        const first = proxy.connect(OTHER, { address: ADDRESS });
        await timers.delay(10);
        const queued = proxy.connect(OWNER, { address: '11:22:33:44:55:66' });
        await timers.delay(10);
        await proxy.dropOwner(OWNER);
        const e = await rejection(queued);
        expect(e.code).to.equal('NOT_FOUND');
        expect(e.message).to.match(/^Connection gatt\d+ was closed$/);
        expect(attempts).to.equal(1);
        expect(second.state).to.equal('disconnected');
        await first;
    });

    it('dropOwner does not affect a connect of another owner', async () => {
        setup();
        peripheral.connectAsync = () =>
            new Promise(resolve =>
                setTimeout(() => {
                    peripheral.state = 'connected';
                    resolve();
                }, 30),
            );
        const pending = proxy.connect(OWNER, { address: ADDRESS });
        await proxy.dropOwner(OTHER);
        const r = await pending;
        expect(r.connectionId).to.equal('gatt1');
    });
});

describe('normalizeUuid', () => {
    it('pads 16-bit UUIDs that noble reports without leading zeros', () => {
        expect(normalizeUuid('ff')).to.equal('00ff');
        expect(normalizeUuid('101')).to.equal('0101');
        expect(normalizeUuid('FFF1')).to.equal('fff1');
        expect(normalizeUuid('0000FFF1-0000-1000-8000-00805F9B34FB')).to.equal('fff1');
        expect(normalizeUuid('6e400001b5a3f393e0a9e50e24dcca9e')).to.equal('6e400001b5a3f393e0a9e50e24dcca9e');
        expect(normalizeUuid('')).to.equal('');
    });
});
