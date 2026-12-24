'use strict';
const k = require('web-push').generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${k.publicKey}\nVAPID_PRIVATE_KEY=${k.privateKey}`);
console.error('\nKeep these forever: changing them silently disconnects every subscriber.');
