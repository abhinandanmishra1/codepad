import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import config from '../utils/config.js';
import logger from '../utils/logger.js';
import { getLanguageById, getStatusById } from '../languages/index.js';
import { canIsolate, nextUid, runCommand } from './isolation.js';
import ResultParser from './ResultParser.js';

const COMPILE_MEMORY_KB = 1024 * 1024;
const NATIVE_OVERHEAD_KB = 64 * 1024;

/** 'tool "a path" file' as a list. The commands are ours; quotes only protect paths. */
function words(command) {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, plain]) => quoted ?? plain);
}

export class ProcessSandbox {
  constructor() {
    this.parser = new ResultParser();
  }

  async execute(submission) {
    if (config.nodeEnv === 'production' && !canIsolate) {
      logger.error({ token: submission.token }, 'Not run: programs cannot be isolated on this server');
      return {
        status: getStatusById(13), // Internal Error
        stdout: null,
        stderr: 'Running code is switched off on this server for now.\n',
        compile_output: null,
        time: 0,
        memory: null,
        exit_code: null,
      };
    }

    const { token, source_code, stdin, cpu_time_limit } = submission;
    const language = getLanguageById(submission.language_id) || submission.language;
    const timeoutSeconds = cpu_time_limit || language.default_cpu_limit || 3.0;
    const timeoutMs = Math.round(timeoutSeconds * 1000);
    const { source_file, compile_cmd, run_cmd, source_code: code } = { ...language, source_code, ...language.resolve?.(source_code || '') };

    const uid = canIsolate ? nextUid() : null;
    const scratchDir = await this.prepare(token, uid, source_file, code || '');
    const clean = (text) => text && text.replaceAll(`/private${scratchDir}`, scratchDir).replaceAll(scratchDir + path.sep, '').replaceAll(scratchDir, '');

    try {
      if (compile_cmd) {
        logger.info({ token, compile_cmd }, `🔨 Compiling [${language.name}]...`);
        const built = await runCommand(words(compile_cmd), {
          cwd: scratchDir,
          uid,
          timeoutMs: Math.max(15000, timeoutMs + 5000),
          memoryKb: COMPILE_MEMORY_KB,
          memoryFlag: 'data',
        });
        if (built.exitCode !== 0 || built.timedOut || built.outputCut) {
          const compile_output = clean(built.stderr || built.stdout) || (built.timedOut ? 'Compiling took too long\n' : 'Compilation failed\n');
          logger.warn({ token, error: compile_output.slice(0, 200) }, `❌ Compilation failed for [${language.name}]`);
          return {
            status: getStatusById(6), // Compilation Error
            stdout: null,
            stderr: null,
            compile_output,
            time: 0,
            memory: 0,
            exit_code: built.exitCode || 1,
          };
        }
      }

      logger.info({ token, run_cmd, timeout: `${timeoutSeconds}s` }, `🚀 Executing [${language.name}]...`);
      const startTime = process.hrtime.bigint();
      const result = await runCommand(words(run_cmd), {
        cwd: scratchDir,
        uid,
        stdin: stdin || '',
        timeoutMs,
        memoryKb: (language.default_memory_limit || 262144) + (language.runtime_overhead || NATIVE_OVERHEAD_KB),
        memoryFlag: language.runtime_overhead ? 'data' : 'as',
      });
      const executionTime = Number(process.hrtime.bigint() - startTime) / 1e9; // in seconds

      const parsed = this.parser.parseExecutionResult(result);
      return {
        ...parsed,
        stdout: clean(parsed.stdout),
        stderr: clean(parsed.stderr),
        compile_output: null,
        time: parseFloat(executionTime.toFixed(3)),
        memory: result.memoryKb,
      };
    } finally {
      await fs.rm(scratchDir, { recursive: true, force: true }).catch((err) => {
        logger.warn({ token, err: err.message }, 'Failed to clean scratchpad directory');
      });
    }
  }

  /** A folder that only this run's user can open, in one that nobody can list. */
  async prepare(token, uid, sourceFile, code) {
    const base = path.join(os.tmpdir(), 'codebox');
    const scratchDir = path.join(base, token);
    await fs.mkdir(base, { recursive: true });
    if (uid !== null) {
      await fs.chown(base, 0, 0);
      await fs.chmod(base, 0o711);
    }
    await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 });
    const sourcePath = path.join(scratchDir, sourceFile);
    await fs.writeFile(sourcePath, code, 'utf-8');
    if (uid !== null) {
      await fs.chown(sourcePath, uid, uid);
      await fs.chown(scratchDir, uid, uid);
    }
    return scratchDir;
  }
}

export default ProcessSandbox;
