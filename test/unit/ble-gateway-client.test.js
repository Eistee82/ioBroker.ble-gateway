// Client helper: error codes and details reach the caller.
const { expect } = require('chai');
const { BleGatewayClient, BleGatewayError } = require('../../build/lib/ble-gateway-client');

function makeClient(answer) {
    const adapter = {
        log: { info() {}, warn() {}, error() {}, debug() {} },
        sendTo: (_instance, _command, _message, callback) => callback(answer),
        subscribeForeignStatesAsync: async () => {},
        unsubscribeForeignStatesAsync: async () => {},
        getForeignStateAsync: async () => ({ val: true }),
        setTimeout: (cb, ms) => setTimeout(cb, ms),
        clearTimeout: t => clearTimeout(t),
    };
    return new BleGatewayClient(adapter);
}

async function failure(answer) {
    try {
        await makeClient(answer).request('gattRead', {});
    } catch (e) {
        return e;
    }
    throw new Error('request did not reject');
}

describe('ble-gateway-client errors', () => {
    it('passes code and details on the error', async () => {
        const e = await failure({
            error: 'Connection Failed to be Established (0x3e)',
            code: 'LINK_FAILED',
            hciStatus: 62,
            rssi: -85,
            rssiAgeMs: 1200,
        });
        expect(e).to.be.instanceOf(BleGatewayError);
        expect(e).to.be.instanceOf(Error);
        expect(e.message).to.equal('Connection Failed to be Established (0x3e)');
        expect(e.code).to.equal('LINK_FAILED');
        expect(e.hciStatus).to.equal(62);
        expect(e.rssi).to.equal(-85);
        expect(e.rssiAgeMs).to.equal(1200);
        expect(e.attError).to.equal(undefined);
    });

    it('old gateway answers still work', async () => {
        const e = await failure({ error: 'x' });
        expect(e).to.be.instanceOf(Error);
        expect(e.message).to.equal('x');
        expect(e.code).to.equal(undefined);
    });

    it('non-string errors become JSON text', async () => {
        const e = await failure({ error: { a: 1 } });
        expect(e.message).to.equal('{"a":1}');
    });
});

describe('ble-gateway-client late replies', () => {
    function makeSpy() {
        const sent = [];
        const adapter = {
            log: { info() {}, warn() {}, error() {}, debug() {} },
            sendTo: (...args) => sent.push(args),
            subscribeForeignStatesAsync: async () => {},
            unsubscribeForeignStatesAsync: async () => {},
            getForeignStateAsync: async () => ({ val: true }),
            setTimeout: (cb, ms) => setTimeout(cb, ms),
            clearTimeout: t => clearTimeout(t),
        };
        return { client: new BleGatewayClient(adapter), sent };
    }
    const late = from => ({
        command: 'subscribe',
        message: { subscriptionId: 'x' },
        from,
        callback: { ack: true, id: 5, message: {}, time: Date.now() },
    });

    it('swallows a late reply from the gateway and sends nothing', () => {
        const { client, sent } = makeSpy();
        expect(client.handleMessage(late('system.adapter.ble-gateway.0'))).to.equal(true);
        expect(sent).to.deep.equal([]);
    });

    it('swallows late replies of a gateway with another instance number', () => {
        const adapter = makeSpy().client;
        const other = new BleGatewayClient(
            {
                log: { info() {}, warn() {}, error() {}, debug() {} },
                sendTo() {},
                subscribeForeignStatesAsync: async () => {},
                unsubscribeForeignStatesAsync: async () => {},
                getForeignStateAsync: async () => ({ val: true }),
                setTimeout: (cb, ms) => setTimeout(cb, ms),
                clearTimeout: t => clearTimeout(t),
            },
            'ble-gateway.1',
        );
        expect(adapter.handleMessage(late('system.adapter.ble-gateway.1'))).to.equal(false);
        expect(other.handleMessage(late('system.adapter.ble-gateway.1'))).to.equal(true);
    });

    it('does not swallow a late reply from another sender', () => {
        const { client } = makeSpy();
        expect(client.handleMessage(late('system.adapter.other.0'))).to.equal(false);
    });

    it('pushes from the gateway are handled as before', () => {
        const { client } = makeSpy();
        const from = 'system.adapter.ble-gateway.0';
        const callback = { ack: false, id: 1 };
        expect(client.handleMessage({ command: 'blePacket', message: { subscriptionId: 'none' }, from })).to.equal(
            true,
        );
        expect(client.handleMessage({ command: 'gattNotify', message: {}, from, callback })).to.equal(true);
        expect(client.handleMessage({ command: 'gattDisconnected', message: {}, from })).to.equal(true);
        expect(client.handleMessage({ command: 'myCommand', message: {}, from: 'system.adapter.other.0' })).to.equal(
            false,
        );
        expect(client.handleMessage(undefined)).to.equal(false);
    });
});
