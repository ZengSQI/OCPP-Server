import { spawn } from 'node:child_process';
import process from 'node:process';

const mode = process.argv[2] === 'start' ? 'start' : 'dev';

const nextCommand = mode === 'start' ? ['next', 'start'] : ['next', 'dev'];
const ocppCommand = ['node', 'server/ocpp16-server.mjs'];

function run(name, command) {
  const [cmd, ...args] = command;
  const child = spawn(cmd, args, {
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      console.log(`[${name}] exited by signal ${signal}`);
      return;
    }
    console.log(`[${name}] exited with code ${code ?? 0}`);
  });

  return child;
}

const nextProc = run('next', nextCommand);
const ocppProc = run('ocpp', ocppCommand);

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`\nReceived ${signal}, shutting down...`);
  nextProc.kill('SIGTERM');
  ocppProc.kill('SIGTERM');

  setTimeout(() => {
    nextProc.kill('SIGKILL');
    ocppProc.kill('SIGKILL');
    process.exit(0);
  }, 3000);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

nextProc.on('exit', () => {
  if (!shuttingDown) {
    shuttingDown = true;
    ocppProc.kill('SIGTERM');
    process.exit(0);
  }
});

ocppProc.on('exit', () => {
  if (!shuttingDown) {
    shuttingDown = true;
    nextProc.kill('SIGTERM');
    process.exit(0);
  }
});
