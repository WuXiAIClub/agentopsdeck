import { chmodSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { creationWorker } from './creation-worker.js';
import { socketResponder } from './creation-socket.js';

// Dedicated service entry point. No application config, personal home or Hub
// connection is loaded. The operator provisions both directories beforehand.
const [profile, generation, database, socket] = process.argv.slice(2);
if (!profile || !generation || !database || !socket || !isAbsolute(database) || !isAbsolute(socket)
  || database === socket || !process.getuid || process.getuid() === 0)
  throw Error('Expected non-root profile, generation, absolute database and socket paths');
for (const path of [dirname(database), dirname(socket)]) {
  const dir = lstatSync(path);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022) !== 0)
    throw Error('Dedicated service-owned directory required');
}
const existing = lstatSync(database, { throwIfNoEntry: false });
if (existing && (!existing.isFile() || existing.uid !== process.getuid() || existing.mode & 0o077))
  throw Error('Private worker database required');
process.umask(0o077);
const db = new DatabaseSync(database);
const agent = process.env.AOD_ISOLATED_AGENT_SOCKET;
if (agent && (agent === socket || agent === database || !lstatSync(agent).isSocket()))
  throw Error('Separate agent socket required');
const { server, drain } = creationWorker(db, profile, generation,
  agent ? socketResponder({ id: profile, generation, socket: agent }) : undefined);
server.listen(socket, () => chmodSync(socket, 0o660));
function stop() {
  server.close(() => { void drain().then(() => db.close()); });
  server.closeAllConnections();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
