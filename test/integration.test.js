const path = require('node:path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');

// Start the adapter in a fresh js-controller and check that it runs.
// The gateway starts no radio process and opens no Bluetooth controller before
// the first subscription, so this works on CI machines without Bluetooth.
// See https://github.com/ioBroker/testing for options.
//
// The additional tests run the real radio process with a simulated noble
// (test/helpers/fake-noble.js): it advertises the device aa:bb:cc:dd:ee:01
// while scanning, and the default controller (hci0) is not probed.
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Adapter with the radio process', getHarness => {
            let harness;

            const send = (command, message) =>
                new Promise(resolve => harness.sendTo('ble-gateway.0', command, message, resolve));
            const stateVal = async id => (await harness.states.getStateAsync(`ble-gateway.0.${id}`))?.val;
            const waitFor = async (check, what, timeoutMs = 15000) => {
                const end = Date.now() + timeoutMs;
                for (;;) {
                    const value = await check();
                    if (value) {
                        return value;
                    }
                    if (Date.now() > end) {
                        throw new Error(`Timeout waiting for ${what}`);
                    }
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
            };

            before(async function () {
                this.timeout(60000);
                harness = getHarness();
                await harness.startAdapterAndWait(false, {
                    IOBROKER_BLE_GATEWAY_TEST_NOBLE: path.join(__dirname, 'helpers', 'fake-noble.js'),
                });
            });

            it('getStatus before the first subscriber', async function () {
                this.timeout(30000);
                const status = await send('getStatus', {});
                expect(status.radio.state).to.equal('stopped');
                expect(status.subscriptions).to.deep.equal([]);
                expect(status.subscribers).to.equal(0);
                expect(status.connections).to.deep.equal([]);
                expect(status.controller).to.deep.equal({ hciId: -1, powerState: 'unknown', scanning: false });
                expect(await stateVal('info.connection')).to.equal(false);
            });

            it('a diagnostic scan on another controller is refused before the radio runs and starts nothing', async function () {
                this.timeout(30000);
                const res = await send('scan', { duration: 500, hciDevice: 1 });
                expect(res.code).to.equal('INVALID_ARGUMENT');
                expect(res.error).to.equal(
                    'Cannot switch to hci1 in-process — please restart the adapter to apply the change.',
                );
                const status = await send('getStatus', {});
                expect(status.radio.state).to.equal('stopped');
            });

            it('subscribe without subscriptionId is rejected with a code', async function () {
                this.timeout(30000);
                const res = await send('subscribe', { filter: {} });
                expect(res.error).to.equal('subscriptionId is required');
                expect(res.code).to.equal('INVALID_ARGUMENT');
            });

            it('an unknown command is answered with a code', async function () {
                this.timeout(30000);
                const res = await send('noSuchCommand', {});
                expect(res.code).to.equal('INVALID_ARGUMENT');
                expect(res.error).to.equal('Unknown command "noSuchCommand"');
            });

            it('subscribe with a malformed filter is rejected and registers nothing', async function () {
                this.timeout(30000);
                const res = await send('subscribe', {
                    subscriptionId: 'bad',
                    filter: { macs: 'aa:bb:cc:dd:ee:ff' },
                });
                expect(res.code).to.equal('INVALID_ARGUMENT');
                expect(res.error).to.equal('filter.macs must be an array of strings');
                const status = await send('getStatus', {});
                expect(status.subscriptions).to.deep.equal([]);
                // The radio process was not started for it.
                expect(status.radio.state).to.equal('stopped');
            });

            it('a reply that nobody waits for is ignored: no answer, nothing registered', async function () {
                this.timeout(30000);
                // The sender gave up on its request, so js-controller delivers the reply as an ordinary
                // message with callback.ack true. Answering it would start a ping-pong with the sender.
                const received = [];
                const collect = (id, state) => {
                    if (id === 'messagebox.system.adapter.test.0' && state?.message) {
                        received.push(state.message);
                    }
                };
                harness.on('stateChange', collect);
                try {
                    await harness.states.pushMessage('system.adapter.ble-gateway.0', {
                        command: 'subscribe',
                        message: { subscriptionId: 'late', filter: { macs: ['11:22:33:44:55:66'] } },
                        from: 'system.adapter.test.0',
                        callback: { ack: true, id: 987654, message: 'late', time: Date.now() },
                    });
                    await new Promise(resolve => setTimeout(resolve, 2000));
                    expect(received).to.deep.equal([]);
                    const status = await send('getStatus', {});
                    expect(status.subscriptions).to.deep.equal([]);
                    expect(status.radio.state).to.equal('stopped');
                } finally {
                    harness.removeListener('stateChange', collect);
                }
            });

            it('subscribe is accepted and starts the radio', async function () {
                this.timeout(30000);
                // The filter matches nothing the simulated noble advertises: packets sent to the
                // harness would be taken for the answer of the next sendTo.
                const res = await send('subscribe', {
                    subscriptionId: 'test',
                    filter: { macs: ['11:22:33:44:55:66'] },
                });
                expect(res.ok).to.equal(true);
                expect(res.controller.scanning).to.equal(true);
                expect(res.controller.hciId).to.equal(0);

                const status = await send('getStatus', {});
                expect(status.radio.state).to.equal('ready');
                expect(status.radio.restarts).to.equal(0);
                expect(status.subscribers).to.equal(1);
                expect(status.subscriptions).to.have.length(1);
                expect(status.controller.scanning).to.equal(true);
                await waitFor(async () => (await stateVal('info.connection')) === true, 'info.connection true');
                expect(await stateVal('info.subscribers')).to.equal(1);
            });

            it('the diagnostic scan lists the simulated device', async function () {
                this.timeout(30000);
                const list = await send('scan', { duration: 500 });
                expect(list).to.be.an('array');
                expect(list.map(d => d.address)).to.include('aa:bb:cc:dd:ee:01');
                expect(list[0].localName).to.equal('fake');
                expect(await send('scan', { duration: 500, namePrefixes: 'nothing' })).to.deep.equal([]);
            });

            it('a diagnostic scan on the configured controller still works', async function () {
                this.timeout(30000);
                const list = await send('scan', { duration: 500, hciDevice: 0 });
                expect(list).to.be.an('array');
                expect(list.map(d => d.address)).to.include('aa:bb:cc:dd:ee:01');
            });

            it('a second diagnostic scan at the same time is BUSY', async function () {
                this.timeout(30000);
                // The harness hands the first message it sees to every pending sendTo, so the
                // answer of the first scan is not awaited here; the test waits until it is over.
                void send('scan', { duration: 800 });
                await new Promise(resolve => setTimeout(resolve, 200));
                const second = await send('scan', { duration: 800 });
                expect(second.code).to.equal('BUSY');
                expect(second.error).to.equal('A diagnostic scan is already running');
                await new Promise(resolve => setTimeout(resolve, 1000));
            });

            it('a diagnostic scan on another controller is refused', async function () {
                this.timeout(30000);
                const res = await send('scan', { duration: 500, hciDevice: 1 });
                expect(res.code).to.equal('INVALID_ARGUMENT');
                expect(res.error).to.equal(
                    'Cannot switch to hci1 in-process — please restart the adapter to apply the change.',
                );
            });

            it('delivers matching advertisements as blePacket', async function () {
                this.timeout(30000);
                // Everything pushed to the harness instance arrives as a message state; collect it all.
                const received = [];
                const collect = (id, state) => {
                    if (id === 'messagebox.system.adapter.test.0' && state?.message) {
                        received.push(state.message);
                    }
                };
                harness.on('stateChange', collect);
                try {
                    harness.sendTo(
                        'ble-gateway.0',
                        'subscribe',
                        { subscriptionId: 'deliver', filter: { macs: ['AA:BB:CC:DD:EE:01'] } },
                        () => undefined,
                    );
                    const packet = await waitFor(
                        () => received.find(m => m.subscriptionId === 'deliver'),
                        'a blePacket',
                    );
                    expect(packet.address).to.equal('aa:bb:cc:dd:ee:01');
                    expect(packet.localName).to.equal('fake');
                    expect(packet.rssi).to.equal(-60);
                    expect(packet.ts).to.be.a('number');
                    harness.sendTo('ble-gateway.0', 'unsubscribe', { subscriptionId: 'deliver' }, () => undefined);
                    await waitFor(
                        async () => JSON.parse(await stateVal('info.subscriptions')).length === 1,
                        'the subscription to be removed',
                    );
                } finally {
                    harness.removeListener('stateChange', collect);
                }
            });

            it('unsubscribe stops the scan', async function () {
                this.timeout(30000);
                const res = await send('unsubscribe', { subscriptionId: 'test' });
                expect(res.ok).to.equal(true);
                const status = await send('getStatus', {});
                expect(status.subscriptions).to.deep.equal([]);
                await waitFor(async () => !(await send('getStatus', {})).controller.scanning, 'the scan to stop');
            });

            it('gattConnect and gattDisconnect through the radio process', async function () {
                this.timeout(30000);
                const res = await send('gattConnect', { address: 'aa:bb:cc:dd:ee:01' });
                expect(res.ok).to.equal(true);
                expect(res.connectionId).to.be.a('string');
                expect(res.address).to.equal('aa:bb:cc:dd:ee:01');
                expect(res.characteristics).to.have.length(1);

                let status = await send('getStatus', {});
                expect(status.connections).to.have.length(1);
                expect(status.connections[0].connectionId).to.equal(res.connectionId);
                await waitFor(async () => (await stateVal('info.connections')) === 1, 'info.connections 1');

                const read = await send('gattRead', {
                    connectionId: res.connectionId,
                    characteristic: 'fff1',
                });
                expect(read.ok).to.equal(true);
                expect(read.data).to.equal('2a');

                const gone = await send('gattDisconnect', { connectionId: res.connectionId });
                expect(gone.ok).to.equal(true);
                status = await send('getStatus', {});
                expect(status.connections).to.deep.equal([]);
                await waitFor(async () => (await stateVal('info.connections')) === 0, 'info.connections 0');

                const again = await send('gattRead', { connectionId: res.connectionId, characteristic: 'fff1' });
                expect(again.code).to.equal('NOT_FOUND');
            });

            it('does not log unexpected warnings or errors', () => {
                const unexpected = harness.getLogs().filter(l => l.level === 'warn' || l.level === 'error');
                expect(unexpected.map(l => l.raw)).to.deep.equal([]);
            });
        });
    },
});
