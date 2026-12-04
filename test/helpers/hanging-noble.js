'use strict';
// The fake noble, but its stopScanningAsync never settles.
const { withBindings: fakeWithBindings } = require('./fake-noble');

module.exports = {
    withBindings(kind, opts) {
        const noble = fakeWithBindings(kind, opts);
        noble.stopImpl = () => new Promise(() => undefined);
        return noble;
    },
};
