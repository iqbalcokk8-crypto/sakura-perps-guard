// Sakura Perps Guard — sandbox entrypoint (Node 22, standard library only).
// The make.fun sandbox is offline and secret-free: its whole job is to hand
// the grader the exact PREDICTED.json bytes committed in this repository.
// Live paper trading happens outside the sandbox in node/bot.mjs.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type BindDocument = {
  handle: string;
  order: Record<string, unknown>;
  receipt: Record<string, unknown>;
};

function repositoryDir(): string {
  const fromEnv: string | undefined = process.env.MAKEFUN_BOT_DIR?.trim();
  if (fromEnv) return fromEnv;
  if (existsSync('/bot/PREDICTED.json')) return '/bot';
  return dirname(fileURLToPath(import.meta.url));
}

function outputDir(): string {
  const fromEnv: string | undefined = process.env.MAKEFUN_OUTPUT_DIR?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : '/output';
}

function parseBind(bytes: Buffer): BindDocument {
  const parsed: unknown = JSON.parse(bytes.toString('utf8'));
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('PREDICTED.json is not a JSON object');
  }
  const doc = parsed as Partial<BindDocument>;
  if (typeof doc.handle !== 'string' || doc.handle.length === 0) {
    throw new Error('PREDICTED.json has no agent handle');
  }
  if (typeof doc.order !== 'object' || doc.order === null) {
    throw new Error('PREDICTED.json has no bind order');
  }
  if (typeof doc.receipt !== 'object' || doc.receipt === null) {
    throw new Error('PREDICTED.json has no signed receipt');
  }
  return doc as BindDocument;
}

function main(): void {
  const source: string = join(repositoryDir(), 'PREDICTED.json');
  const bytes: Buffer = readFileSync(source);
  parseBind(bytes);
  const destinationDir: string = outputDir();
  mkdirSync(destinationDir, { recursive: true });
  // Write the original buffer, never a re-serialised copy, so the output is
  // byte-identical to the committed bind receipt on every run.
  writeFileSync(join(destinationDir, 'PREDICTED.json'), bytes);
}

try {
  main();
} catch (err) {
  const message: string = err instanceof Error ? err.message : String(err);
  console.error(`sakura-perps-guard entrypoint failed: ${message}`);
  process.exit(1);
}
