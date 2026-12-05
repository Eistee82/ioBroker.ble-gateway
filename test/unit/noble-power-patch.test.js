const { expect } = require('chai');
const { applyNoblePowerPatch, createControllerBackHandler } = require('../../build/lib/noble-power-patch');

function fakeProto() {
    const proto = {
        calls: [],
        pollIsDevUp(...args) {
            this.calls.push(args);
            return 'orig';
        },
    };
    return proto;
}

function instance(proto, over = {}) {
    return Object.assign(Object.create(proto), {
        calls: [],
        _state: 'poweredOff',
        _isDevUp: false,
        _userChannel: false,
        _socket: { isDevUp: () => true },
    }, over);
}

describe('noble-power-patch', () => {
    describe('with a fake prototype', () => {
        let proto;
        let backs;
        beforeEach(() => {
            proto = fakeProto();
            backs = [];
            expect(applyNoblePowerPatch(proto, h => backs.push(h))).to.equal(true);
        });

        it('swallows the poll once the controller is back and reports it once per instance', () => {
            const hci = instance(proto);
            expect(hci.pollIsDevUp()).to.equal(undefined);
            expect(hci.calls).to.have.length(0);
            expect(backs).to.deep.equal([hci]);
            hci.pollIsDevUp();
            expect(hci.calls).to.have.length(0);
            expect(backs).to.have.length(1);
        });

        it('reports a second instance too', () => {
            const a = instance(proto);
            const b = instance(proto);
            a.pollIsDevUp();
            b.pollIsDevUp();
            expect(backs).to.deep.equal([a, b]);
        });

        it('calls the original while the socket is down', () => {
            const hci = instance(proto, { _socket: { isDevUp: () => false } });
            expect(hci.pollIsDevUp(1, 2)).to.equal('orig');
            expect(hci.calls).to.deep.equal([[1, 2]]);
            expect(backs).to.have.length(0);
        });

        for (const [name, over] of [
            ['poweredOn', { _state: 'poweredOn' }],
            ['null state', { _state: null }],
            ['_isDevUp null', { _isDevUp: null }],
            ['user channel', { _userChannel: true }],
            [
                'isDevUp throws',
                {
                    _socket: {
                        isDevUp: () => {
                            throw new Error('x');
                        },
                    },
                },
            ],
        ]) {
            it(`calls the original: ${name}`, () => {
                const hci = instance(proto, over);
                expect(hci.pollIsDevUp()).to.equal('orig');
                expect(hci.calls).to.have.length(1);
                expect(backs).to.have.length(0);
            });
        }

        it('wraps only once, the first callback stays', () => {
            const other = [];
            expect(applyNoblePowerPatch(proto, h => other.push(h))).to.equal(true);
            const hci = instance(proto);
            hci.pollIsDevUp();
            expect(backs).to.have.length(1);
            expect(other).to.have.length(0);
            const hci2 = instance(proto, { _socket: { isDevUp: () => false } });
            hci2.pollIsDevUp();
            expect(hci2.calls).to.have.length(1);
        });

        it('returns false for unusable prototypes', () => {
            expect(applyNoblePowerPatch(null, () => {})).to.equal(false);
            expect(applyNoblePowerPatch('x', () => {})).to.equal(false);
            expect(applyNoblePowerPatch({}, () => {})).to.equal(false);
            expect(applyNoblePowerPatch({ pollIsDevUp: 1 }, () => {})).to.equal(false);
        });
    });

    describe('against the real noble Hci', () => {
        const Hci = require('@stoprocent/noble/lib/hci-socket/hci.js');
        const real = Hci.prototype;
        const original = real.pollIsDevUp;
        let backs;

        before(() => {
            backs = [];
            expect(applyNoblePowerPatch(real, h => backs.push(h))).to.equal(true);
        });
        after(() => {
            real.pollIsDevUp = original;
            delete real[Symbol.for('iobroker.ble-gateway.noble-power-patch')];
        });

        function make(socketUp) {
            const calls = { init: 0, start: 0, remove: 0 };
            const hci = Object.create(real);
            Object.assign(hci, {
                _state: 'poweredOff',
                _isDevUp: false,
                _isStarted: false,
                _userChannel: false,
                _devUpPollTimer: null,
                _socket: {
                    isDevUp: () => socketUp,
                    removeAllListeners: () => calls.remove++,
                    start: () => calls.start++,
                },
                init: () => calls.init++,
                setSocketFilter() {},
                readLeSupportedFeatures() {},
                emit() {},
            });
            return { hci, calls };
        }

        it('does not reinitialise when the controller is back and reports it', () => {
            const { hci, calls } = make(true);
            hci.pollIsDevUp();
            expect(calls).to.deep.equal({ init: 0, start: 0, remove: 0 });
            expect(backs).to.include(hci);
        });

        it('runs the real poll while the controller is still down', () => {
            const before = backs.length;
            const { hci, calls } = make(false);
            hci.pollIsDevUp();
            expect(calls.init).to.equal(0);
            expect(backs).to.have.length(before);
        });
    });

    describe('createControllerBackHandler', () => {
        it('sends one fail with the reason', () => {
            const sent = [];
            const h = createControllerBackHandler(m => sent.push(m), 1, () => false);
            h();
            h();
            expect(sent).to.deep.equal([{ t: 'fail', reason: 'controller hci1 is back after a power loss' }]);
        });
        it('sends nothing while shutting down', () => {
            const sent = [];
            createControllerBackHandler(m => sent.push(m), 0, () => true)();
            expect(sent).to.have.length(0);
        });
    });
});
