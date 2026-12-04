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
