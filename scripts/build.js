// A tiny stand-in for a real build: copies src/ to dist/ with a build stamp.
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('dist', { recursive: true });
cpSync('src', 'dist', { recursive: true });
writeFileSync('dist/BUILD', `built ${new Date().toISOString()}\n`);
console.log('build ok');
