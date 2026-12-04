'use strict';
// A radio process that writes a lot to stderr (many lines, then one very long line
// without a newline) and keeps answering: the supervisor must keep draining the pipe
// and log only the first lines.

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
        const line = `${'x'.repeat(98)}\n`;
        for (let i = 0; i < 20000; i++) {
            process.stderr.write(line);
        }
        process.stderr.write('y'.repeat(100000));
        process.send({ t: 'state', powerState: 'poweredOn', scanning: false });
    } else if (msg.t === 'req') {
        process.send({ t: 'res', id: msg.id, result: 'ok' });
    } else if (msg.t === 'shutdown') {
        process.exit(0);
    }
});
