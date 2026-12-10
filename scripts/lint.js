// A tiny stand-in for a real linter: fails on `console.log` left in src/.
import { readdirSync, readFileSync } from 'node:fs';

const offenders = readdirSync('src').filter((file) => readFileSync(`src/${file}`, 'utf8').includes('console.log'));
if (offenders.length > 0) {
	console.error(`console.log found in: ${offenders.join(', ')}`);
	process.exit(1);
}
console.log('lint ok');
