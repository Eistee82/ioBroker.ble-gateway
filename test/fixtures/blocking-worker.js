'use strict';
// A minimal radio process for the supervisor tests: it speaks just enough of
// the protocol (heartbeat, state after init, answers to requests) and blocks
// its whole event loop on a request with `payload.block === true`.

if (typeof process.send !== 'function') {
    process.exit(1);
}

process.on('disconnect', () => process.exit(0));

setInterval(() => process.send({ t: 'hb', lagMs: 0 }), 200);

process.on('message', msg => {
    if (!msg || typeof msg !== 'object') {
        return;
    }
    if (msg.t === 'init') {
        process.send({ t: 'log', level: 'info', msg: JSON.stringify(process.execArgv) });
        process.send({ t: 'state', powerState: 'poweredOn', scanning: false });
    } else if (msg.t === 'req') {
        if (msg.payload && msg.payload.block === true) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
        }
        process.send({ t: 'res', id: msg.id, result: 'ok' });
    } else if (msg.t === 'shutdown') {
        process.exit(0);
    }
});
