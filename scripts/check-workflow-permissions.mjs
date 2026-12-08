#!/usr/bin/env node
// SN-CI-009: least-privilege GITHUB_TOKEN guard (docs/security/devsecops-pipeline.md §0, §5).
//
// Fails when a workflow:
//   - has no top-level `permissions:`, or grants anything beyond read/none there
//     (`read-all`, `write-all`, or any `<scope>: write`);
//   - gives a job `write-all` / `read-all`;
//   - gives a job a `write` scope that is not on the allow-list below.
//
// Usage: node scripts/check-workflow-permissions.mjs [workflow files...]
// With no arguments it checks every .yml/.yaml file in .github/workflows.
//
// The parser reads only the `permissions` blocks GitHub accepts (a scalar, a flow mapping
// `{ a: b }`, or an indented `scope: level` mapping), so it needs no YAML dependency.

import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Write scopes each job may hold, by workflow file and job id. Anything else is refused.
 * Keep this short and justify every entry: it is the reviewable record of who can write what.
 */
export const ALLOWED_WRITES = {
  'devsecops.yml': {
    secrets: ['security-events'], // upload gitleaks SARIF to code scanning
    sast: ['security-events'], // upload Semgrep SARIF to code scanning
    'iac-and-fs': ['security-events'], // upload Trivy SARIF to code scanning
    'dependency-review': ['pull-requests'], // post the dependency-review summary comment
  },
  'scorecard.yml': {
    analysis: ['security-events', 'id-token'], // upload SARIF; OIDC to publish Scorecard results
  },
};

const LEVELS = new Set(['read', 'write', 'none']);

function stripComment(line) {
  // A `#` starts a comment at line start or after whitespace (workflow values here never quote one).
  const at = line.search(/(^|\s)#/);
  return (at === -1 ? line : line.slice(0, at)).replace(/\s+$/, '');
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

/** Parses the value of a `permissions:` key starting at `lines[i]`; returns { value, error }. */
function readPermissions(lines, i, keyIndent) {
  const inline = stripComment(lines[i]).replace(/^\s*permissions:\s*/, '');
  if (inline !== '') {
    if (inline === '{}') return { value: {} };
    const flow = inline.match(/^\{(.*)\}$/);
    if (flow) {
      const map = {};
      for (const part of flow[1].split(',').map((p) => p.trim()).filter(Boolean)) {
        const m = part.match(/^([a-z-]+)\s*:\s*([a-z]+)$/);
        if (!m) return { error: `cannot read permissions entry "${part}"` };
        map[m[1]] = m[2];
      }
      return { value: map };
    }
    return { value: inline.replace(/^["']|["']$/g, '') };
  }
  const map = {};
  for (let j = i + 1; j < lines.length; j++) {
    const raw = stripComment(lines[j]);
    if (raw.trim() === '') continue;
    if (indentOf(raw) <= keyIndent) break;
    const m = raw.trim().match(/^([a-z-]+)\s*:\s*([a-z]+)$/);
    if (!m) return { error: `cannot read permissions entry "${raw.trim()}"` };
    map[m[1]] = m[2];
  }
  return { value: map };
}

/** Returns { top, jobs: { id: perms|undefined } } for one workflow's text. */
export function extractPermissions(text) {
  const lines = text.split(/\r?\n/);
  const result = { top: undefined, jobs: {}, errors: [] };
  let inJobs = false;
  let job = null;
  let jobIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]);
    if (line.trim() === '') continue;
    const indent = indentOf(line);
    if (indent === 0) {
      inJobs = /^jobs:\s*$/.test(line);
      job = null;
      if (/^permissions:/.test(line)) {
        const { value, error } = readPermissions(lines, i, 0);
        if (error) result.errors.push(`top-level: ${error}`);
        result.top = value;
      }
      continue;
    }
    if (!inJobs) continue;
    if (jobIndent === -1 || indent === jobIndent) {
      const m = line.trim().match(/^([A-Za-z0-9_-]+):\s*$/);
      if (m && (jobIndent === -1 || indent === jobIndent)) {
        jobIndent = indent;
        job = m[1];
        result.jobs[job] = undefined;
        continue;
      }
    }
    if (job && indent === jobIndent + 2 && /^\s*permissions:/.test(line)) {
      const { value, error } = readPermissions(lines, i, indent);
      if (error) result.errors.push(`job "${job}": ${error}`);
      result.jobs[job] = value;
    }
  }
  return result;
}

/** Returns a list of human-readable violations for one workflow. */
export function checkWorkflow(fileName, text, allowed = ALLOWED_WRITES) {
  const name = basename(fileName);
  const { top, jobs, errors } = extractPermissions(text);
  const problems = errors.map((e) => `${name}: ${e}`);

  if (top === undefined) {
    problems.push(`${name}: no top-level "permissions:"; set "permissions: contents: read"`);
  } else if (typeof top === 'string') {
    problems.push(`${name}: top-level "permissions: ${top}" is too broad; use "contents: read"`);
  } else {
    for (const [scope, level] of Object.entries(top)) {
      if (!LEVELS.has(level)) problems.push(`${name}: top-level ${scope}: unknown level "${level}"`);
      else if (level === 'write') {
        problems.push(`${name}: top-level grants ${scope}: write; grant it on the job that needs it`);
      }
    }
  }

  const allowedJobs = allowed[name] ?? {};
  for (const [job, perms] of Object.entries(jobs)) {
    if (perms === undefined) continue; // inherits the (checked) top-level default
    if (typeof perms === 'string') {
      problems.push(`${name}: job "${job}" sets "permissions: ${perms}"; list the scopes it needs`);
      continue;
    }
    const ok = new Set(allowedJobs[job] ?? []);
    for (const [scope, level] of Object.entries(perms)) {
      if (!LEVELS.has(level)) {
        problems.push(`${name}: job "${job}" ${scope}: unknown level "${level}"`);
      } else if (level === 'write' && !ok.has(scope)) {
        problems.push(
          `${name}: job "${job}" grants ${scope}: write, which is not allow-listed in ` +
            'scripts/check-workflow-permissions.mjs',
        );
      }
    }
  }
  return problems;
}

function main(argv) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const dir = join(root, '.github', 'workflows');
  const files = argv.length
    ? argv
    : readdirSync(dir)
        .filter((f) => /\.ya?ml$/.test(f))
        .sort()
        .map((f) => join(dir, f));
  const problems = files.flatMap((f) => checkWorkflow(f, readFileSync(f, 'utf8')));
  if (problems.length) {
    for (const p of problems) console.error(`✗ ${p}`);
    console.error(`\n${problems.length} workflow permission problem(s). See docs/security/devsecops-pipeline.md §5.`);
    process.exit(1);
  }
  console.log(`✓ ${files.length} workflow(s): least-privilege GITHUB_TOKEN`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
