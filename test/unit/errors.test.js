// Typed gateway error codes.
const { expect } = require('chai');
const {
    GatewayError,
    toErrorPayload,
    fromErrorPayload,
    RADIO_RESTART_ABORTED,
    RADIO_RESTARTING,
    GATEWAY_STOPPING,
} = require('../../build/lib/errors');

const HOYMILES_RETRY_RE = /Unknown Connection Identifier|Disconnected \d+|Connection Failed to be Established/i;

describe('errors', () => {
    it('classifies noble HCI status errors as LINK_FAILED, text unchanged', () => {
        for (const [msg, st] of [
            ['Connection Failed to be Established (0x3e)', 0x3e],
            ['Unknown Connection Identifier (0x2)', 0x02],
            ['Connection Timeout (0x8)', 0x08],
            ['LMP Response Timeout / LL Response Timeout (0x22)', 0x22],
            ['Command Disallowed (0xc)', 0x0c],
        ]) {
            expect(toErrorPayload(new Error(msg))).to.deep.equal({ error: msg, code: 'LINK_FAILED', hciStatus: st });
        }
    });
    it('classifies "Disconnected <reason>" as LINK_FAILED', () =>
        expect(toErrorPayload(new Error('Disconnected 62'))).to.deep.equal({
            error: 'Disconnected 62',
            code: 'LINK_FAILED',
            hciStatus: 62,
        }));
    it('classifies what noble says about a controller that went away as RADIO_UNAVAILABLE, text unchanged', () => {
        for (const msg of [
            'cleanup',
            'Disconnected cleanup',
            'Cannot connect while adapter state is poweredOff (not poweredOn)',
        ]) {
            expect(toErrorPayload(new Error(msg))).to.deep.equal({ error: msg, code: 'RADIO_UNAVAILABLE' });
            expect(HOYMILES_RETRY_RE.test(msg), msg).to.equal(false);
        }
    });
    it('maps other errors and strings to INTERNAL', () => {
        expect(toErrorPayload(new Error('boom'))).to.deep.equal({ error: 'boom', code: 'INTERNAL' });
        expect(toErrorPayload('text')).to.deep.equal({ error: 'text', code: 'INTERNAL' });
    });
    it('keeps code and details of a GatewayError and omits unset details', () => {
        const t = 'ATT error 0x0d (invalid attribute value length) on fff1';
        expect(toErrorPayload(new GatewayError('ATT_ERROR', t, { attError: 0x0d }))).to.deep.equal({
            error: t,
            code: 'ATT_ERROR',
            attError: 13,
        });
        expect(Object.keys(toErrorPayload(new GatewayError('TIMEOUT', 'x', { rssi: undefined })))).to.deep.equal([
            'error',
            'code',
        ]);
    });
    it('round-trips through fromErrorPayload', () => {
        const e = fromErrorPayload({
            error: 'Connect timeout for aa:bb:cc:dd:ee:ff',
            code: 'TIMEOUT',
            rssi: -85,
            rssiAgeMs: 1200,
        });
        expect(e).to.be.instanceOf(GatewayError);
        expect([e.message, e.code]).to.deep.equal(['Connect timeout for aa:bb:cc:dd:ee:ff', 'TIMEOUT']);
        expect(e.details).to.deep.equal({ rssi: -85, rssiAgeMs: 1200 });
        expect(fromErrorPayload({ error: 'x', code: 'NOPE' }).code).to.equal('INTERNAL');
    });
    it('radio texts never trigger the Hoymiles fast retry, link failures still do', () => {
        for (const t of [
            RADIO_RESTART_ABORTED,
            RADIO_RESTARTING,
            GATEWAY_STOPPING,
            'Bluetooth adapter not powered on (state=poweredOff)',
        ]) {
            expect(HOYMILES_RETRY_RE.test(t), t).to.equal(false);
        }
        for (const t of [
            'Connection Failed to be Established (0x3e)',
            'Unknown Connection Identifier (0x2)',
            'Disconnected 62',
        ]) {
            expect(HOYMILES_RETRY_RE.test(t), t).to.equal(true);
        }
    });
});
