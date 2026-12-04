const { expect } = require('chai');
const { createIpcSender } = require('../../build/lib/ipc-send');

const ADS = { t: 'ads', ads: [] };
const HB = { t: 'hb', lagMs: 0 };

function makeRaw() {
    const raw = (msg, cb) => {
        raw.sent.push(msg);
        raw.callbacks.push(cb);
        return raw.result;
    };
    raw.sent = [];
    raw.callbacks = [];
    raw.result = true;
    return raw;
}

describe('createIpcSender', () => {
    it('sends a message and reports true', () => {
        const raw = makeRaw();
        const send = createIpcSender(raw);
        expect(send(HB)).to.equal(true);
        expect(raw.sent).to.deep.equal([HB]);
    });

    it('does not send a new ads message while the previous one was not handed over', () => {
        const raw = makeRaw();
        const send = createIpcSender(raw);
        expect(send(ADS)).to.equal(true);
        expect(send(ADS)).to.equal(false);
        expect(send(ADS)).to.equal(false);
        expect(raw.sent).to.have.length(1);
        raw.callbacks[0](null);
        expect(send(ADS)).to.equal(true);
        expect(raw.sent).to.have.length(2);
    });

    it('always sends all other message types, also while ads wait', () => {
        const raw = makeRaw();
        const send = createIpcSender(raw);
        send(ADS);
        expect(send(HB)).to.equal(true);
        expect(send({ t: 'log', level: 'debug', msg: 'x' })).to.equal(true);
        expect(send({ t: 'state', powerState: 'poweredOn', scanning: true })).to.equal(true);
        expect(raw.sent).to.have.length(4);
    });

    it('a throwing raw send returns false and does not block later ads', () => {
        const real = makeRaw();
        let throwing = true;
        const sender = createIpcSender((msg, cb) => {
            if (throwing) {
                throw new Error('EPIPE');
            }
            return real(msg, cb);
        });
        expect(sender(ADS)).to.equal(false);
        expect(sender(HB)).to.equal(false);
        throwing = false;
        expect(sender(ADS)).to.equal(true);
    });

    it('a raw send that reports congestion returns false but still counts as sent', () => {
        const raw = makeRaw();
        raw.result = false;
        const send = createIpcSender(raw);
        expect(send(ADS)).to.equal(false);
        expect(raw.sent).to.have.length(1);
        expect(send(ADS)).to.equal(false);
        expect(raw.sent).to.have.length(1);
        raw.callbacks[0](null);
        send(ADS);
        expect(raw.sent).to.have.length(2);
    });

    it('a send callback that reports an error still frees the ads backpressure', () => {
        const raw = makeRaw();
        const send = createIpcSender(raw);
        expect(send(ADS)).to.equal(true);
        expect(send(ADS)).to.equal(false);
        raw.callbacks[0](new Error('EPIPE'));
        expect(send(ADS)).to.equal(true);
        expect(raw.sent).to.have.length(2);
    });
});
