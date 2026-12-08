#!/usr/bin/env node
'use strict';
// Source archive for the published image: create it from one commit (no history), scan every file name and
// file body for denied names, and check that the unpacked archive is exactly the commit's Git tree.
//
//   node source-archive.cjs create <repository> <40-hex commit> <new .tar.gz>
//   node source-archive.cjs scan <.tar.gz> --deny-list-sha256 <64-hex>     (names: TOYBACO_SOURCE_DENY_NAMES)
//   node source-archive.cjs verify <.tar.gz> --tree <40-hex tree> [--sha256 <64-hex>]
//   node source-archive.cjs provenance <.tar.gz> --commit <40-hex> --tree <40-hex>   (SLSA v1 predicate on stdout)
//
// The denied names come only from the environment (one per line; blank lines and surrounding spaces are
// dropped) and must hash to the pinned list, so this file and the workflow never carry them. Matching ignores
// ASCII case. A hit stops the caller: nothing is rewritten. Hits print the archive path, or only the entry
// number when the path itself contains a name.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const BLOCK = 512;

class UsageError extends Error {}

function fail(message) {
  process.stderr.write(`ERROR[source-archive]: ${message}\n`);
  process.exit(1);
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} needs a value`);
  args.splice(index, 2);
  return value;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function regularFile(file, label) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) fail(`${label} is not a regular file: ${file}`);
}

// The canonical deny list: one name per line, trimmed, blank lines and repeats dropped, sorted (UTF-16 code
// unit order), joined by "\n". The order of the lines in the secret does not matter.
function denyNames(pinnedSha256) {
  const raw = process.env.TOYBACO_SOURCE_DENY_NAMES || '';
  const names = [...new Set(raw.split('\n').map(line => line.trim()).filter(Boolean))].sort();
  if (names.length === 0) fail('TOYBACO_SOURCE_DENY_NAMES is empty');
  const digest = crypto.createHash('sha256').update(names.join('\n'), 'utf8').digest('hex');
  if (!HEX64.test(pinnedSha256 || '')) throw new UsageError('--deny-list-sha256 needs 64 lowercase hex digits');
  if (digest !== pinnedSha256) fail('TOYBACO_SOURCE_DENY_NAMES does not match the pinned deny list');
  return names;
}

// ASCII letters only are folded, so UTF-8 multi-byte sequences keep their bytes.
function asciiLower(buffer) {
  const lowered = Buffer.from(buffer);
  for (let index = 0; index < lowered.length; index += 1) {
    const byte = lowered[index];
    if (byte >= 0x41 && byte <= 0x5a) lowered[index] = byte + 0x20;
  }
  return lowered;
}

function field(header, start, length) {
  const slice = header.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end < 0 ? slice.length : end).toString('utf8');
}

function octal(header, start, length) {
  const text = field(header, start, length).trim();
  if (!/^[0-7]+$/.test(text)) throw new Error('invalid tar number field');
  return Number.parseInt(text, 8);
}

function paxRecords(data) {
  const records = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) throw new Error('invalid pax record');
    const length = Number.parseInt(data.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > data.length) {
      throw new Error('invalid pax record length');
    }
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals < 0) throw new Error('invalid pax record');
    records[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return records;
}

// Every entry of an uncompressed tar: its path, type, mode, link target and body.
function tarEntries(tar) {
  const entries = [];
  let offset = 0;
  let pending = {};
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every(byte => byte === 0)) break;
    const stored = octal(header, 148, 8);
    let sum = 0;
    for (let index = 0; index < BLOCK; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index];
    if (sum !== stored) throw new Error('tar header checksum mismatch');
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error('truncated tar entry');
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x' || type === 'g') {
      const records = paxRecords(data);
      entries.push({ path: `(pax ${type === 'g' ? 'global' : 'extended'} header)`, type, mode: 0, link: '', data, meta: true });
      if (type === 'x') pending = { ...pending, ...records };
      continue;
    }
    if (type === 'L' || type === 'K') {
      const value = data.toString('utf8').replace(/\0+$/, '');
      entries.push({ path: '(long name header)', type, mode: 0, link: '', data, meta: true });
      pending = { ...pending, [type === 'L' ? 'path' : 'linkpath']: value };
      continue;
    }
    const prefix = field(header, 345, 155);
    const name = pending.path || (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    const link = pending.linkpath || field(header, 157, 100);
    entries.push({ path: name, type, mode: octal(header, 100, 8), link, data, meta: false });
    pending = {};
  }
  return entries;
}

function readArchive(file) {
  regularFile(file, 'archive');
  return tarEntries(zlib.gunzipSync(fs.readFileSync(file)));
}

function scan(args) {
  const names = denyNames(option(args, '--deny-list-sha256'));
  if (args.length !== 1) throw new UsageError('scan takes one archive');
  const [file] = args;
  const needles = names.map(name => asciiLower(Buffer.from(name, 'utf8')));
  const entries = readArchive(file);
  const hits = [];
  entries.forEach((entry, index) => {
    const label = Buffer.from(`${entry.path}\n${entry.link}`, 'utf8');
    const loweredLabel = asciiLower(label);
    const loweredBody = asciiLower(entry.data);
    const inName = needles.some(needle => loweredLabel.includes(needle));
    const inBody = needles.some(needle => loweredBody.includes(needle));
    if (inName || inBody) hits.push({ index, entry, inName, inBody });
  });
  for (const hit of hits) {
    const where = [hit.inName ? 'name' : '', hit.inBody ? 'content' : ''].filter(Boolean).join('+');
    const shown = hit.inName ? `(entry ${hit.index}; the path itself contains a denied name)` : hit.entry.path;
    process.stdout.write(`TOYBACO_SOURCE_NAME_HIT ${where} ${shown}\n`);
  }
  if (hits.length > 0) {
    process.stdout.write(`TOYBACO_SOURCE_NAME_SCAN=FAIL hits=${hits.length} entries=${entries.length}\n`);
    process.exit(1);
  }
  process.stdout.write(`TOYBACO_SOURCE_NAME_SCAN=PASS entries=${entries.length} names=${names.length}\n`);
}

function create(args) {
  if (args.length !== 3) throw new UsageError('create takes <repository> <commit> <new archive>');
  const [repository, commit, output] = args;
  if (!HEX40.test(commit)) throw new UsageError('commit must be 40 lowercase hex digits');
  const resolved = spawnSync('git', ['-C', repository, 'rev-parse', '--verify', `${commit}^{commit}`], { encoding: 'utf8' });
  if (resolved.status !== 0 || resolved.stdout.trim() !== commit) fail(`commit is not in the repository: ${commit}`);
  const out = fs.createWriteStream(output, { flags: 'wx', mode: 0o600 });
  const archive = spawn('git', ['-C', repository, 'archive', '--format=tar', `--prefix=postiz-${commit}/`, commit],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const gzip = zlib.createGzip({ level: 9 });
  archive.stdout.pipe(gzip).pipe(out);
  let exitCode;
  archive.on('close', code => { exitCode = code; });
  out.on('error', error => fail(error.message));
  out.on('close', () => {
    const settle = () => {
      if (exitCode !== 0) {
        fs.rmSync(output, { force: true });
        fail(`git archive failed: ${exitCode}`);
      }
      const digest = sha256File(output);
      process.stdout.write(`TOYBACO_SOURCE_ARCHIVE=${output} sha256=${digest} bytes=${fs.statSync(output).size}\n`);
    };
    if (exitCode === undefined) archive.on('close', settle); else settle();
  });
}

function git(gitDir, workTree, args, input) {
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.fileMode=true',
    '-c', 'core.symlinks=true', `--git-dir=${gitDir}`, `--work-tree=${workTree}`, ...args],
  { encoding: 'utf8', input, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull } });
  if (result.status !== 0) fail(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

function verify(args) {
  const tree = option(args, '--tree');
  const expectedSha256 = option(args, '--sha256');
  if (args.length !== 1) throw new UsageError('verify takes one archive');
  const [file] = args;
  if (!HEX40.test(tree || '')) throw new UsageError('--tree needs 40 lowercase hex digits');
  if (expectedSha256 !== undefined && !HEX64.test(expectedSha256)) throw new UsageError('--sha256 needs 64 lowercase hex digits');
  const digest = sha256File(file);
  if (expectedSha256 !== undefined && digest !== expectedSha256) fail(`archive sha256 mismatch: ${digest}`);
  const entries = readArchive(file).filter(entry => !entry.meta);
  const roots = new Set(entries.map(entry => entry.path.split('/')[0]));
  if (roots.size !== 1) fail('archive must hold exactly one top-level directory');
  const [root] = roots;
  if (!/^postiz-[0-9a-f]{40}$/.test(root)) fail('archive top-level directory must be postiz-<commit>');
  for (const entry of entries) {
    if (!['0', '5', '2'].includes(entry.type)) fail(`unsupported archive entry type ${entry.type}: ${entry.path}`);
    const parts = entry.path.replace(/\/$/, '').split('/');
    if (parts.some(part => part === '' || part === '.' || part === '..') || path.isAbsolute(entry.path)) {
      fail(`unsafe archive path: ${entry.path}`);
    }
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'toybaco-source-archive-'));
  try {
    const unpacked = path.join(scratch, 'tree');
    fs.mkdirSync(unpacked, { mode: 0o700 });
    const extracted = spawnSync('tar', ['-xzf', file, '-C', unpacked, '--no-same-owner'], { encoding: 'utf8' });
    if (extracted.status !== 0) fail(`tar extraction failed: ${extracted.stderr.trim()}`);
    const workTree = path.join(unpacked, root);
    const repository = path.join(scratch, 'index');
    const initialized = spawnSync('git', ['init', '--quiet', repository], { encoding: 'utf8' });
    if (initialized.status !== 0) fail(`git init failed: ${initialized.stderr.trim()}`);
    const gitDir = path.join(repository, '.git');
    git(gitDir, workTree, ['add', '--all', '--force', '--', '.']);
    const actual = git(gitDir, workTree, ['write-tree']).trim();
    if (actual !== tree) fail(`unpacked tree ${actual} differs from ${tree}`);
    process.stdout.write(`TOYBACO_SOURCE_ARCHIVE_TREE=${actual} sha256=${digest}\n`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function githubEnv(name, pattern) {
  const value = process.env[name] || '';
  if (!pattern.test(value)) fail(`${name} is missing or malformed`);
  return value;
}

// SLSA v1 provenance of the image: the commit, its Git tree and the source archive that the image labels name.
// The archive digest is computed here from the file, not taken from an argument.
function provenance(args) {
  const commit = option(args, '--commit');
  const tree = option(args, '--tree');
  if (args.length !== 1) throw new UsageError('provenance takes one archive');
  if (!HEX40.test(commit || '') || !HEX40.test(tree || '')) throw new UsageError('--commit and --tree need 40 lowercase hex digits');
  const [file] = args;
  regularFile(file, 'archive');
  const server = githubEnv('GITHUB_SERVER_URL', /^https:\/\/[a-z0-9.-]+$/);
  const repository = githubEnv('GITHUB_REPOSITORY', /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
  const workflowRef = githubEnv('GITHUB_WORKFLOW_REF', /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml@refs\/heads\/[A-Za-z0-9_./-]+$/);
  const ref = githubEnv('GITHUB_REF', /^refs\/heads\/[A-Za-z0-9_./-]+$/);
  if (!workflowRef.startsWith(`${repository}/`) || !workflowRef.endsWith(`@${ref}`)) fail('GITHUB_WORKFLOW_REF is not this repository and ref');
  const workflowPath = workflowRef.slice(repository.length + 1, workflowRef.lastIndexOf('@'));
  const runId = githubEnv('GITHUB_RUN_ID', /^[1-9][0-9]*$/);
  const runAttempt = githubEnv('GITHUB_RUN_ATTEMPT', /^[1-9][0-9]*$/);
  const predicate = {
    buildDefinition: {
      buildType: 'https://actions.github.io/buildtypes/workflow/v1',
      externalParameters: { workflow: { ref, repository: `${server}/${repository}`, path: workflowPath } },
      internalParameters: { github: {
        event_name: githubEnv('GITHUB_EVENT_NAME', /^[a-z_]+$/),
        repository_id: githubEnv('GITHUB_REPOSITORY_ID', /^[1-9][0-9]*$/),
        repository_owner_id: githubEnv('GITHUB_REPOSITORY_OWNER_ID', /^[1-9][0-9]*$/),
        runner_environment: githubEnv('RUNNER_ENVIRONMENT', /^(github-hosted|self-hosted)$/),
      } },
      resolvedDependencies: [
        { uri: `git+${server}/${repository}@${ref}`, digest: { gitCommit: commit } },
        { name: 'source-archive', uri: `postiz/${commit}.tar.gz`, digest: { sha256: sha256File(file) },
          annotations: { gitTree: tree, format: 'git archive --format=tar | gzip, no history' } },
      ],
    },
    runDetails: {
      builder: { id: `${server}/${workflowRef}` },
      metadata: { invocationId: `${server}/${repository}/actions/runs/${runId}/attempts/${runAttempt}` },
    },
  };
  process.stdout.write(`${JSON.stringify(predicate, null, 2)}\n`);
}

function main(argv) {
  const [command, ...args] = argv;
  try {
    if (command === 'create') return create(args);
    if (command === 'scan') return scan(args);
    if (command === 'verify') return verify(args);
    if (command === 'provenance') return provenance(args);
    throw new UsageError('command must be create, scan, verify or provenance');
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`usage error: ${error.message}\n`);
      process.exit(64);
    }
    fail(error.message);
  }
}

main(process.argv.slice(2));
