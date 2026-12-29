import fs from 'node:fs';
import path from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const srcPath = path.join(botDir, 'PREDICTED.json');
const dstPath = path.join(outputDir, 'PREDICTED.json');

if (!fs.existsSync(srcPath)) {
  console.error(`PREDICTED.json not found at ${srcPath}`);
  process.exit(1);
}

fs.mkdirSync(outputDir, { recursive: true });
const bytes = fs.readFileSync(srcPath);
fs.writeFileSync(dstPath, bytes);
console.log(`Copied ${srcPath} to ${dstPath} (${bytes.byteLength} bytes)`);
