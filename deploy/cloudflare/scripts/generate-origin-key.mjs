#!/usr/bin/env node
// Prints a fresh ML-DSA-65 Bouncer origin key. Store the seed as the
// BOUNCER_ORIGIN_SEED Worker secret (secrets.json / .dev.vars); never commit it.
import { generateOriginKeyPair } from "@bouncer/client";

const key = await generateOriginKeyPair();
console.log(JSON.stringify({ BOUNCER_ORIGIN_SEED: key.seed, kid: key.kid }, null, 2));
