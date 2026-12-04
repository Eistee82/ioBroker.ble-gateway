'use strict';
// Stands in for an adapter process that is terminated while its radio process hangs:
// it starts the supervisor with the blocking worker, blocks the worker, asks the
// supervisor to stop and exits the way js-controller does a moment later.
// It prints the pid of the radio process.

const path = require('node:path');
const { RadioSupervisor } = require('../../build/lib/radio-supervisor');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const quiet = () => undefined;

async function main() {
    const sup = new RadioSupervisor({
        log: { debug: quiet, info: quiet, warn: quiet, error: quiet },
        timers: { setTimeout: (cb, ms) => setTimeout(cb, ms), clearTimeout: t => clearTimeout(t), delay: sleep },
        title: 'ble-gateway-radio-test',
        resolveHci: async () => 0,
        debug: () => false,
        onAds: quiet,
        onPush: quiet,
        onChange: quiet,
        workerPath: path.join(__dirname, 'blocking-worker.js'),
    });
    await sup.start();
    for (let i = 0; i < 100 && !sup.isReady(); i++) {
        await sleep(20);
    }
    const pid = sup.status().pid;
    sup.request('gattRead', 'h.0', { connectionId: 'gatt1', block: true }).catch(quiet);
    await sleep(300);
    console.log(`CHILD ${pid}`);
    void sup.stop();
    setTimeout(() => process.exit(0), 500);
}

main().catch(e => {
    console.error(e);
    process.exit(2);
});
