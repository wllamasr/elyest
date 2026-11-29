/**
 * Documentation check, run by `bun run docs:check` and in CI.
 * 1. Every runtime export of every package entry point (`exports` in its package.json) is mentioned in at least one wiki page.
 * 2. Every link between wiki pages points to a page that exists, and its #anchor (if any) to a heading of that page.
 * Exit code 1 with a list of problems when anything fails.
 */
import 'reflect-metadata';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const wikiDir = join(root, 'wiki');
const problems: string[] = [];

if (!existsSync(wikiDir)) {
  console.error('wiki/ does not exist');
  process.exit(1);
}

const pages = readdirSync(wikiDir).filter((file) => file.endsWith('.md'));
const pageNames = new Set(pages.map((file) => file.replace(/\.md$/, '')));
const wikiText = pages.map((file) => readFileSync(join(wikiDir, file), 'utf8')).join('\n');

// 1. Export coverage
const packagesDir = join(root, 'packages');
for (const dir of readdirSync(packagesDir)) {
  const manifestPath = join(packagesDir, dir, 'package.json');
  if (!existsSync(manifestPath)) continue;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name: string; exports?: Record<string, string> };
  for (const [subpath, file] of Object.entries(manifest.exports ?? {})) {
    const entry = join(packagesDir, dir, file);
    const module = await import(entry);
    const importPath = subpath === '.' ? manifest.name : `${manifest.name}/${subpath.replace(/^\.\//, '')}`;
    for (const name of Object.keys(module)) {
      if (name === 'default') continue;
      const mentioned = new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`).test(wikiText);
      if (!mentioned) problems.push(`Undocumented export: ${name} (from ${importPath})`);
    }
  }
}

// 2. Links between wiki pages: [text](Page-Name) or [text](Page-Name#anchor)
// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens
const slug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[`*_]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');
const anchors = new Map<string, Set<string>>();
for (const file of pages) {
  const text = readFileSync(join(wikiDir, file), 'utf8').replace(/```[\s\S]*?```/g, '');
  anchors.set(file.replace(/\.md$/, ''), new Set([...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => slug(match[1]!))));
}
const linkPattern = /\[[^\]]*\]\(([^)\s]+)\)/g;
for (const file of pages) {
  const text = readFileSync(join(wikiDir, file), 'utf8').replace(/```[\s\S]*?```/g, '');
  for (const match of text.matchAll(linkPattern)) {
    const target = match[1]!;
    if (/^(https?:|mailto:)/.test(target)) continue;
    const [pagePart, anchor] = target.split('#');
    const page = pagePart ? decodeURIComponent(pagePart) : file.replace(/\.md$/, '');
    if (!pageNames.has(page)) {
      problems.push(`${file}: link to missing page "${page}"`);
      continue;
    }
    if (anchor && !anchors.get(page)!.has(decodeURIComponent(anchor))) problems.push(`${file}: link to missing heading "${page}#${anchor}"`);
  }
}

if (problems.length) {
  console.error(`docs:check found ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(`docs:check passed: ${pages.length} wiki pages, every export documented, every link and anchor resolves.`);
