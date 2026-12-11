import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

// Preserve the demo's stdout/stderr and arrival times. Write evidence only on a successful exit.
const started = performance.now();
const timestamp = Math.floor(Date.now() / 1000);
const child = spawn(process.execPath, ['scripts/demo.js'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const frames = [];
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8');
  stream.on('data', text => {
    frames.push([Number(((performance.now() - started) / 1000).toFixed(3)), 'o', text.replace(/\r?\n/g, '\r\n')]);
    process.stdout.write(text);
  });
}
const [code] = await once(child, 'close');
if (code !== 0) throw new Error(`Demo exited with code ${code}.`);
const header = { version: 2, width: 120, height: 35, timestamp, title: 'CRM callback replay and recovery',
  command: 'node scripts/demo.js', duration: frames.at(-1)[0] };
mkdirSync('demo', { recursive: true });
writeFileSync('demo/recording.cast', [header, ...frames].map(item => JSON.stringify(item)).join('\n') + '\n');
writeFileSync('demo/output.txt', frames.map(frame => frame[2].replace(/\r\n/g, '\n')).join(''));
