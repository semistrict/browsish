// Password managers do their cryptography in a worker, which has the keys.
globalThis.worker = new Worker("worker.js");
