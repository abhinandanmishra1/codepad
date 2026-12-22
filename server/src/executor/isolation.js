/**
 * Runs one command of a submission, apart from the server and from other submissions.
 *
 * In the Docker image every run gets a user of its own, an empty environment and limits on memory, processes and files.
 * On a laptop (macOS, or Linux without root) only the environment, the time and the output are limited.
 */
import { execFile, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { promisify } from 'util';
import logger from '../utils/logger.js';

const execFileAsync = promisify(execFile);

export const OUTPUT_LIMIT = 1024 * 1024;
const FIRST_UID = 20000;
const UIDS = 10000;
const [SETPRIV, PRLIMIT, TIME] = ['/usr/bin/setpriv', '/usr/bin/prlimit', '/usr/bin/time'];
const LIMITS = ['--nproc=128', '--nofile=256', '--fsize=16777216', '--core=0'];
const SEGMENTATION_FAULT = 139; // how `time` reports it: 128 + signal 11

const asUser = (uid) => [SETPRIV, `--reuid=${uid}`, `--regid=${uid}`, '--clear-groups', '--no-new-privs', '--inh-caps=-all'];

function environment(home) {
  return { PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: 'C.UTF-8' };
}

function check() {
  if (process.platform !== 'linux' || process.getuid() !== 0) return false;
  const [command, ...args] = [...asUser(FIRST_UID), PRLIMIT, ...LIMITS, TIME, '-f', '%M', 'true'];
  const { status, error, stderr } = spawnSync(command, args, { env: environment('/') });
  if (status === 0) return true;
  logger.error({ err: error?.message || String(stderr) }, 'Programs cannot be isolated here');
  return false;
}

export const canIsolate = check();

let turn = (process.pid % 100) * 100; // two servers in one container don't use the same users
/** A user for one run. Nobody else has it, so nobody else can read or stop what belongs to the run. */
export function nextUid() {
  turn = (turn + 1) % UIDS;
  return FIRST_UID + turn;
}

/** The living processes of a user. */
export function processesOf(uid) {
  return fs
    .readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
        return new RegExp(`^Uid:\\t${uid}\\t`, 'm').test(status) && !/^State:\tZ/m.test(status);
      } catch {
        return false; // it ended in the meantime
      }
    });
}

/** `kill -1` as that user reaches all its processes at once, also those that left the process group. */
async function killAllOf(uid) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (processesOf(uid).length === 0) return;
    const [command, ...args] = [...asUser(uid), '/bin/sh', '-c', `[ "$(id -u)" = ${uid} ] && kill -s KILL -- -1`];
    await execFileAsync(command, args, { env: environment('/') }).catch(() => {}); // the user may be at its limit of processes
    for (const pid of processesOf(uid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // it ended in the meantime
      }
    }
  }
  logger.error({ uid, left: processesOf(uid).length }, 'Processes of a finished run are still there');
}

function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // it ended in the meantime
  }
}

/** The most memory the command used, in KB. `time` writes it to a file that the program can't reach. */
function readMemory(file) {
  try {
    const last = fs.readFileSync(file, 'utf8').trim().split('\n').pop();
    return /^\d+$/.test(last) ? Number(last) : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * @param {string[]} command program and arguments; no shell
 * @param {object} options
 * @param {string} options.cwd the folder of this run
 * @param {number|null} options.uid its user, or null where programs can't be isolated
 * @param {string} options.memoryFlag what `prlimit` counts: `as` for native programs, `data` for runtimes that reserve far more than they use
 */
export function runCommand(command, { cwd, uid, stdin = '', timeoutMs, memoryKb, memoryFlag }) {
  return new Promise((resolve) => {
    const memoryFile = `${cwd}.memory`;
    const limited = [PRLIMIT, ...LIMITS, `--${memoryFlag}=${memoryKb * 1024}`];
    const [file, ...args] = uid === null ? command : [TIME, '-q', '-f', '%M', '-o', memoryFile, ...asUser(uid), ...limited, ...command];
    const child = spawn(file, args, { cwd, env: environment(cwd), stdio: ['pipe', 'pipe', 'pipe'], detached: true });

    const output = { stdout: [], stderr: [] };
    const size = { stdout: 0, stderr: 0 };
    let timedOut = false;
    let outputCut = false;
    let failure = null;

    let stopped = Promise.resolve();
    const stop = () => {
      stopped = uid === null ? Promise.resolve(killGroup(child)) : stopped.then(() => killAllOf(uid));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);

    child.stdin.on('error', () => {}); // the program ended without reading all of it
    child.stdin.end(stdin);
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', (chunk) => {
        const room = OUTPUT_LIMIT - size[name];
        if (room > 0) output[name].push(chunk.subarray(0, room));
        size[name] += chunk.length;
        if (chunk.length > room && !outputCut) {
          outputCut = true;
          stop();
        }
      });
    }

    child.on('error', (err) => {
      failure = err;
    });
    child.on('exit', () => {
      clearTimeout(timer);
      stop(); // whatever it left in the background keeps the output open
    });
    child.on('close', async (code, signal) => {
      clearTimeout(timer);
      await stopped; // a result means that nothing of the run is left
      const crashed = uid !== null && code === SEGMENTATION_FAULT;
      resolve({
        exitCode: failure ? 1 : code,
        signal: crashed ? 'SIGSEGV' : signal,
        timedOut,
        outputCut,
        stdout: Buffer.concat(output.stdout).toString(),
        stderr: Buffer.concat(output.stderr).toString() || failure?.message || '',
        memoryKb: uid === null ? null : readMemory(memoryFile),
      });
    });
  });
}
