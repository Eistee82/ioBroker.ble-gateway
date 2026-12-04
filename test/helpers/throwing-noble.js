'use strict';
// A test noble whose withBindings throws, like a noble that cannot load.
module.exports = {
    withBindings() {
        throw new Error('noble cannot be loaded');
    },
};
