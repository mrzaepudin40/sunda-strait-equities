// Sunda Strait Equities — sandbox entrypoint (Node 22, standard library only).
// The grading sandbox has no network and no secrets. Its single job is to
// hand the signed bind receipt to the scorer, byte for byte, every run.
// Live paper trading happens outside the sandbox in node/bot.mjs.

import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const receiptPath = join(sourceDir, 'PREDICTED.json');
const targetPath = join(outputDir, 'PREDICTED.json');

const size = statSync(receiptPath).size;
if (size === 0 || size > 16384) {
  console.error(`PREDICTED.json has an invalid size: ${size} bytes`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(receiptPath, targetPath);
console.log(`copied PREDICTED.json (${size} bytes) to ${targetPath}`);
