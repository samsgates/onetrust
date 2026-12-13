import { startWorker } from './worker/runner.js';
import { closePool } from './db/pool.js';
import { config } from './config.js';
// Domain modules register their approval handlers on import.
import './domain/ledger/routes.js';
import './domain/governance/routes.js';
import './domain/change/actions.js';
import './domain/admin/routes.js';
import './domain/intake/routes.js';
import './domain/mcp/service.js';

config();
const ac = new AbortController();
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { console.log(JSON.stringify({ level: 'info', msg: `received ${sig}, draining` })); ac.abort(); });
console.log(JSON.stringify({ level: 'info', msg: 'worker started', concurrency: config().WORKER_CONCURRENCY }));
await startWorker(ac.signal);
await closePool();
process.exit(0);
