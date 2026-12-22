import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import { ProcessSandbox } from '../src/executor/ProcessSandbox.js';
import { canIsolate, processesOf } from '../src/executor/isolation.js';
import { getLanguageById } from '../src/languages/index.js';

const C = 50;
const CPP = 54;
const JAVA = 62;
const JS = 63;
const PYTHON = 71;
const TYPESCRIPT = 74;
const MB = 1024;

const sandbox = new ProcessSandbox();
let runs = 0;

/** Straight into the sandbox: the text scanner in front of it must not be what makes these pass. */
function run(languageId, source_code, more = {}) {
  runs += 1;
  return sandbox.execute({ token: `isolation-${process.pid}-${runs}`, language: getLanguageById(languageId), source_code, ...more });
}

// A user of its own, and limits, need root on Linux: `docker run` with the image has both, a laptop doesn't.
const isolated = { skip: canIsolate ? false : 'needs root on Linux: run it in the Docker image' };

test('a program sees only a clean environment', async () => {
  process.env.MADE_UP_SECRET = 'made-up-value';
  const programs = {
    [PYTHON]: 'import os\nprint("\\n".join(f"{k}={v}" for k, v in os.environ.items()))',
    [JS]: 'for (const [k, v] of Object.entries(process.env)) console.log(`${k}=${v}`);',
    [JAVA]: 'public class Main { public static void main(String[] a) { System.getenv().forEach((k, v) -> System.out.println(k + "=" + v)); } }',
    [C]: 'extern char **environ;\nint main() { for (char **e = environ; *e; e++) puts(*e); }',
  };
  try {
    await Promise.all(
      Object.entries(programs).map(async ([id, source]) => {
        const { stdout, stderr } = await run(id, source);
        assert.ok(stdout, stderr);
        const names = stdout.trim().split('\n').map((line) => line.split('=')[0]);
        const extra = names.filter((name) => !['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_CTYPE'].includes(name));
        // macOS adds one name of its own
        assert.deepStrictEqual(extra.filter((name) => !name.startsWith('__CF')), []);
      })
    );
  } finally {
    delete process.env.MADE_UP_SECRET;
  }
});

test('the compiler cannot read what only the server may', isolated, async () => {
  const file = `/tmp/only-for-the-server-${process.pid}`;
  await fs.writeFile(file, 'made-up-value', { mode: 0o600 });
  try {
    const result = await run(C, `#include "${file}"\nint main() { return 0; }`);
    assert.strictEqual(result.status.id, 6);
    assert.match(result.compile_output, /Permission denied/);
    assert.doesNotMatch(result.compile_output, /made-up-value/);
  } finally {
    await fs.rm(file);
  }
});

test('a program that never reads a large input leaves the server alive', async () => {
  const result = await run(PYTHON, 'print("done")', { stdin: 'x'.repeat(5_000_000) });
  assert.strictEqual(result.status.id, 3);
  assert.strictEqual(result.stdout.trim(), 'done');
});

test('endless output is cut and the program is stopped', async () => {
  const started = Date.now();
  const result = await run(PYTHON, 'while True: print("x" * 1000)', { cpu_time_limit: 10 });
  assert.strictEqual(result.status.id, 11);
  assert.match(result.stderr, /Output limit exceeded/);
  assert.ok(result.stdout.length <= 1024 * 1024);
  assert.ok(Date.now() - started < 8000);
});

test('characters that arrive in two pieces stay whole', async () => {
  const result = await run(PYTHON, 'print("€" * 200000)');
  assert.strictEqual(result.stdout.trim(), '€'.repeat(200000));
});

test('a program has a user of its own that cannot become root', isolated, async () => {
  const source = 'import os\nprint(os.getuid(), os.getgid(), os.getgroups())\ntry:\n  os.setuid(0); print("root")\nexcept OSError: print("refused")';
  const [one, two] = await Promise.all([run(PYTHON, source), run(PYTHON, source)]);
  const [first, second] = [one, two].map((result) => result.stdout.trim().split('\n'));
  for (const [ids, answer] of [first, second]) {
    assert.match(ids, /^2\d{4} 2\d{4} \[\]$/);
    assert.strictEqual(answer, 'refused');
  }
  assert.notStrictEqual(first[0], second[0]);
});

test('a program cannot read the server, other programs or its results', isolated, async () => {
  const source = `import os
for path in ("/proc/${process.pid}/environ", "/tmp/codebox"):
  try:
    print(open(path).read() if path.startswith("/proc") else os.listdir(path))
  except OSError as error:
    print(type(error).__name__)`;
  const result = await run(PYTHON, source);
  assert.deepStrictEqual(result.stdout.trim().split('\n'), ['PermissionError', 'PermissionError']);
});

test('700 MB are refused in every language', isolated, async () => {
  const programs = {
    [PYTHON]: ['x = bytearray(700 * 2**20)\nprint("got it")', /MemoryError/],
    [CPP]: ['int main() { vector<char> v(700u << 20, 1); cout << "got it" << v.size(); }', /bad_alloc/],
    [JAVA]: ['public class Main { public static void main(String[] a) { long[] x = new long[90_000_000]; System.out.println("got it" + x.length); } }', /OutOfMemoryError/],
    [JS]: ['const all = [];\nfor (let i = 0; i < 7; i++) all.push(Buffer.alloc(100 * 2 ** 20, 1));\nconsole.log("got it");', /memory|allocation/i],
  };
  await Promise.all(
    Object.entries(programs).map(async ([id, [source, message]]) => {
      const result = await run(id, source);
      assert.strictEqual(result.status.id, 11, `${getLanguageById(id).name}: ${result.stdout}`);
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stdout || '', /got it/);
    })
  );
});

test('the memory shown is that of the program', isolated, async () => {
  const [small, large] = await Promise.all([run(PYTHON, 'print(1)'), run(PYTHON, 'x = bytearray(200 * 2**20)\nprint(1)')]);
  assert.ok(small.memory > 1 * MB && small.memory < 50 * MB, String(small.memory));
  assert.ok(large.memory > 200 * MB && large.memory < 260 * MB, String(large.memory));
});

test('a fork bomb stops at its limit and nothing is left of it', isolated, async () => {
  const source = `import os, time
made = 0
try:
  while made < 1000:
    if os.fork() == 0:
      time.sleep(60)
      os._exit(0)
    made += 1
except OSError:
  print("stopped", made, os.getuid())`;
  const result = await run(PYTHON, source);
  const [word, made, uid] = result.stdout.trim().split(' ');
  assert.strictEqual(word, 'stopped');
  assert.ok(Number(made) < 128);
  assert.deepStrictEqual(processesOf(Number(uid)), []);
});

test('a process in the background ends with its program, also after a timeout', isolated, async () => {
  const hide = 'import os, time\nprint(os.getuid(), flush=True)\nif os.fork() == 0:\n  os.setsid()\n  time.sleep(60)\n';
  const started = Date.now();
  const [ended, timedOut] = await Promise.all([run(PYTHON, hide), run(PYTHON, `${hide}while True: pass`, { cpu_time_limit: 1 })]);
  assert.strictEqual(ended.status.id, 3);
  assert.strictEqual(timedOut.status.id, 5);
  assert.ok(Date.now() - started < 5000);
  for (const { stdout } of [ended, timedOut]) assert.deepStrictEqual(processesOf(Number(stdout.trim())), []);
});

test('a crash in C is still a segmentation fault', async () => {
  const result = await run(C, 'int main() { char *volatile p = 0; printf("%d", *p); return 0; }');
  assert.strictEqual(result.status.id, 7);
});

test('nothing stays on the disk', async () => {
  const result = await run(PYTHON, 'import os\nopen("left", "w").write("x")\nos.symlink("/etc/hostname", "link")\nprint(os.getcwd())');
  await assert.rejects(fs.access(result.stdout.trim() || '/missing'));
  await fs.access('/etc/hostname').catch(() => assert.strictEqual(process.platform, 'darwin'));
});

test('TypeScript compiles within its limits', async () => {
  const result = await run(TYPESCRIPT, 'const x: number = 41;\nconsole.log(x + 1);');
  assert.strictEqual(result.stdout?.trim(), '42', result.compile_output || result.stderr);
});
