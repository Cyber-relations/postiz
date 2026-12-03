'use strict';
// Runtime installer and verifier for the OS source backports in the Postiz runtime
// image. It never runs or suppresses a scanner. Driven by
// config/postiz-os-backport.json, so each package is defined in one place. The config
// has no backport today: the glibc backport (CVE-2026-5435, CVE-2026-19499) was
// retired when Debian shipped 2.41-12+deb13u5, and the runtime uses Debian's own
// glibc and zlib.
//
//   --install <build-out-dir> <backport-config.json>
//     Root-only, during the image build. Reads the builder stage's build-stamp.json
//     in <build-out-dir>, matches it to a package entry in the config, requires the
//     base image's binaries to be the exact reviewed prior version (a different
//     base, for example a Debian point release or fix, fails closed with the
//     TOYBACO_POSTIZ_OS_BACKPORT=BASE_MOVED line and needs a new review), checks
//     the .deb bytes against the stamp, installs the rebuilt +toybaco1 package(s)
//     with dpkg and saves the stamp under STAMP_DIR. Nothing calls it while the
//     config has no backport.
//
//   verify <backport-config.json>
//     Verifies every configured backport is installed at its +toybaco1 version with
//     the ABI unchanged (the real ELF DT_SONAME and machine of the shared object,
//     in the package's own layout) and reads each saved stamp. For every retired
//     backport it verifies Debian's own binaries: installed, of the runtime
//     architecture, not a +toybaco rebuild, at or above the Debian fixed version
//     (dpkg --compare-versions) and unmodified (dpkg --verify). It prints the combined
//     proof (JSON on stdout) consumed by verify-postiz-os-backport-classification.mjs.
//     The TOYBACO_POSTIZ_OS_BACKPORT= lines go to stderr; the first one always counts
//     the backports, the retired backports and the binaries checked, and says NONE
//     when nothing was checked.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const POLICY = 'toybaco-postiz-os-source-backport-v1';
const STAMP_DIR = '/usr/local/share/toybaco/os-backport';
const stampPathFor = sourcePackage => path.join(STAMP_DIR, `${sourcePackage}-build-stamp.json`);
// ELF e_machine per Debian architecture.
const ELF_MACHINE = Object.freeze({ amd64: 62, arm64: 183 });
const HEX64 = /^[0-9a-f]{64}$/;
const DEBIAN_VERSION = /^(?:\d+:)?[0-9][A-Za-z0-9.+~-]*$/;

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function run(binary, args) {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 120000 });
  assert.equal(result.status, 0, `${binary} ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
  return result.stdout;
}
const dpkgField = (pkg, field) => run('dpkg-query', ['-W', `-f=\${${field}}`, pkg]).trim();

function regularFile(file) {
  const stat = fs.lstatSync(file);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), `regular file required: ${file}`);
  return fs.readFileSync(file);
}

// Minimal ELF64 little-endian reader: machine and DT_SONAME, found through the
// program headers (PT_DYNAMIC and the PT_LOAD mapping of DT_STRTAB), so it does not
// depend on section headers or on binutils being present in the runtime image.
function readElf(bytes) {
  assert.ok(bytes.length >= 64 && bytes.readUInt32BE(0) === 0x7f454c46, 'not an ELF file');
  assert.equal(bytes[4], 2, 'only ELF64 is supported');
  assert.equal(bytes[5], 1, 'only little-endian ELF is supported');
  const machine = bytes.readUInt16LE(18);
  const phoff = Number(bytes.readBigUInt64LE(0x20));
  const phentsize = bytes.readUInt16LE(0x36);
  const phnum = bytes.readUInt16LE(0x38);
  const loads = [];
  let dynamic = null;
  for (let i = 0; i < phnum; i += 1) {
    const at = phoff + i * phentsize;
    assert.ok(at + 56 <= bytes.length, 'truncated program header');
    const type = bytes.readUInt32LE(at);
    const offset = Number(bytes.readBigUInt64LE(at + 8));
    const vaddr = Number(bytes.readBigUInt64LE(at + 0x10));
    const filesz = Number(bytes.readBigUInt64LE(at + 0x20));
    if (type === 1) loads.push({ offset, vaddr, filesz });
    if (type === 2) dynamic = { offset, filesz };
  }
  if (!dynamic) return { machine, soname: null };
  const toOffset = vaddr => {
    const seg = loads.find(s => vaddr >= s.vaddr && vaddr < s.vaddr + s.filesz);
    assert.ok(seg, 'DT_STRTAB is not mapped by a PT_LOAD segment');
    return seg.offset + (vaddr - seg.vaddr);
  };
  let strtab = null;
  let sonameOffset = null;
  for (let at = dynamic.offset; at + 16 <= dynamic.offset + dynamic.filesz; at += 16) {
    const tag = bytes.readBigInt64LE(at);
    const value = Number(bytes.readBigUInt64LE(at + 8));
    if (tag === 0n) break;
    if (tag === 5n) strtab = value; // DT_STRTAB
    if (tag === 14n) sonameOffset = value; // DT_SONAME
  }
  if (strtab === null || sonameOffset === null) return { machine, soname: null };
  const start = toOffset(strtab) + sonameOffset;
  const end = bytes.indexOf(0, start);
  assert.ok(end > start, 'DT_SONAME string is not terminated');
  return { machine, soname: bytes.toString('latin1', start, end) };
}

// dpkg path-exclude/path-include filters in configuration order (dpkg.cfg, then
// dpkg.cfg.d in lexical order); the last matching filter decides. Patterns are
// fnmatch(3) globs without FNM_PATHNAME, so '*' also matches '/'.
function dpkgPathFilters(configRoot = '/etc/dpkg') {
  const files = [path.join(configRoot, 'dpkg.cfg')];
  try {
    for (const name of fs.readdirSync(path.join(configRoot, 'dpkg.cfg.d')).sort()) {
      files.push(path.join(configRoot, 'dpkg.cfg.d', name));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const filters = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const line of text.split('\n')) {
      const match = /^\s*path-(exclude|include)(?:\s*=\s*|\s+)(\S+)\s*$/.exec(line);
      if (match) filters.push({ include: match[1] === 'include', pattern: globPattern(match[2]) });
    }
  }
  return filters;
}

function globPattern(glob) {
  let source = '';
  for (const character of glob) {
    if (character === '*') source += '.*';
    else if (character === '?') source += '.';
    else source += character.replace(/[\\^$.+()|{}[\]]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

function excludedByDpkg(file, filters) {
  let excluded = false;
  for (const filter of filters) if (filter.pattern.test(file)) excluded = !filter.include;
  return excluded;
}

function validateConfig(configBytes) {
  const config = JSON.parse(configBytes);
  assert.equal(config.policy, POLICY, 'unexpected backport policy');
  // Zero backports is a valid config (every backport retired); a missing list is not.
  assert.ok(Array.isArray(config.packages), 'config must list its backports (packages), even when there are none');
  assert.ok(Array.isArray(config.retired_backports), 'config must list its retired backports, even when there are none');
  assert.ok(config.runtime_base && typeof config.runtime_base.architecture === 'string', 'config must name the runtime architecture');
  const backported = new Set(config.packages.flatMap(pkg => pkg.binary_packages || []));
  for (const r of config.retired_backports) {
    assert.ok(r.source_package && Array.isArray(r.binary_packages) && r.binary_packages.length >= 1,
      'retired entry must name a source and binary packages');
    assert.ok(Array.isArray(r.cves) && r.cves.length >= 1, 'retired entry must name its CVEs');
    assert.match(String(r.debian_fixed_version), DEBIAN_VERSION, 'retired entry must name the Debian fixed version');
    assert.doesNotMatch(r.debian_fixed_version, /toybaco/, 'the Debian fixed version must be Debian\'s own');
    assert.match(String(r.retired_backport_version), /\+toybaco\d+$/, 'retired entry must name the retired +toybaco version');
    for (const name of r.binary_packages) assert.ok(!backported.has(name), `${name} is both backported and retired`);
  }
  for (const pkg of config.packages) {
    assert.ok(pkg.source_package && Array.isArray(pkg.binary_packages) && pkg.binary_packages.length >= 1,
      'package entry must name a source and binary packages');
    assert.ok(pkg.installed_prior && pkg.installed_fixed && pkg.installed_prior !== pkg.installed_fixed,
      'package entry must have distinct prior/fixed versions');
    assert.ok(typeof pkg.soname === 'string' && pkg.soname.length > 0, 'package entry must name a soname');
    assert.ok(['symlink', 'file'].includes(pkg.soname_layout), 'package entry must name its soname layout');
    if (pkg.soname_layout === 'symlink') assert.ok(pkg.sofile, 'a symlink layout names the versioned object file');
  }
  return config;
}
const packageBySource = (config, sourcePackage) => {
  const pkg = config.packages.find(p => p.source_package === sourcePackage);
  assert.ok(pkg, `config has no package ${sourcePackage}`);
  return pkg;
};

// The build stage's record. Common fields plus package-specific evidence.
function validateStamp(stamp, pkg) {
  assert.equal(stamp.source_package, pkg.source_package, 'stamp source package differs from the config');
  assert.equal(stamp.installed_fixed, pkg.installed_fixed, 'stamp version differs from the config');
  assert.match(stamp.architecture, /^[a-z0-9-]+$/);
  const debs = stamp.debs;
  for (const name of pkg.binary_packages) {
    const entry = debs[name];
    assert.ok(entry && entry.file && HEX64.test(entry.sha256), `stamp lacks a .deb for ${name}`);
    const epochless = pkg.installed_fixed.replace(/^\d+:/, '');
    assert.equal(entry.file, `${name}_${epochless}_${stamp.architecture}.deb`, `stamp .deb name for ${name}`);
  }
}

// The soname of the installed package in its own layout: a symlink to the
// versioned object file (zlib) or the shared object itself (glibc since 2.34).
// The real ELF must carry DT_SONAME == soname and the architecture's machine.
function verifyLibrary(pkg, files, architecture, root = '/') {
  const at = file => path.join(root, file);
  const candidates = files.filter(file => path.basename(file) === pkg.soname);
  assert.equal(candidates.length, 1, `${pkg.source_package} must ship exactly one ${pkg.soname}`);
  const sonamePath = candidates[0];
  const stat = fs.lstatSync(at(sonamePath));
  let objectPath;
  if (pkg.soname_layout === 'symlink') {
    assert.ok(stat.isSymbolicLink(), `${sonamePath} must be a symlink`);
    const target = fs.readlinkSync(at(sonamePath));
    assert.equal(target, pkg.sofile, `${pkg.soname} resolves to unexpected ${target}`);
    objectPath = path.join(path.dirname(sonamePath), target);
    assert.ok(files.includes(objectPath), `${pkg.source_package} must ship ${objectPath}`);
  } else {
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${sonamePath} must be a regular file`);
    objectPath = sonamePath;
  }
  const elf = readElf(regularFile(at(objectPath)));
  assert.equal(elf.soname, pkg.soname, `${objectPath} DT_SONAME is ${elf.soname}`);
  assert.equal(elf.machine, ELF_MACHINE[architecture], `${objectPath} ELF machine is ${elf.machine}`);
  return { soname: pkg.soname, object: path.basename(objectPath), elf_soname: elf.soname,
    elf_machine: elf.machine, soname_unchanged: true };
}

// dpkg --verify of one package: no changed file, and a missing file only where the
// image's dpkg path filters exclude it (documentation in the slim Debian base).
function dpkgVerifyClean(name, filters) {
  const verified = spawnSync('dpkg', ['--verify', name], { encoding: 'utf8', timeout: 120000 });
  assert.equal(verified.status, 0, `dpkg --verify ${name} failed`);
  const unexpected = verified.stdout.split('\n').filter(Boolean).filter(line => {
    const missing = /^missing\s+(?:c\s+)?(\/\S+)$/.exec(line);
    return !(missing && excludedByDpkg(missing[1], filters));
  });
  assert.equal(unexpected.length, 0, `dpkg --verify ${name} reported changes: ${unexpected.join('; ')}`);
}

function verifyInstalled(pkg, architecture) {
  const binaries = {};
  const filters = dpkgPathFilters();
  for (const name of pkg.binary_packages) {
    const version = dpkgField(name, 'Version');
    const status = dpkgField(name, 'Status');
    const arch = dpkgField(name, 'Architecture');
    assert.equal(version, pkg.installed_fixed, `installed ${name} is not the backport: ${version}`);
    assert.equal(status, 'install ok installed', `installed ${name} status: ${status}`);
    assert.equal(arch, architecture, `installed ${name} architecture ${arch}`);
    dpkgVerifyClean(name, filters);
    binaries[name] = { version, status, architecture: arch };
  }
  const files = run('dpkg-query', ['-L', ...pkg.binary_packages]).split('\n').map(s => s.trim()).filter(Boolean);
  return { binaries, abi: verifyLibrary(pkg, files, architecture) };
}

// A retired backport ships Debian's own package: every binary installed, of the
// runtime architecture, not a +toybaco rebuild, at or above the Debian fixed version
// and unmodified. `system` supplies the dpkg queries, so the rule is testable without
// dpkg: query(name) -> {version, status, architecture}, atLeast(version, floor) ->
// boolean (dpkg --compare-versions ge), verifyClean(name) throws on a changed file.
function verifyRetired(entry, architecture, system) {
  const binaries = {};
  for (const name of entry.binary_packages) {
    const { version, status, architecture: arch } = system.query(name);
    assert.equal(status, 'install ok installed', `retired ${entry.source_package}: ${name} status ${status}`);
    assert.equal(arch, architecture, `retired ${entry.source_package}: ${name} architecture ${arch}`);
    assert.match(version, DEBIAN_VERSION, `retired ${entry.source_package}: ${name} version ${version}`);
    if (/toybaco/.test(version)) {
      throw new Error(`TOYBACO_POSTIZ_OS_BACKPORT=REBUILD_LEFT source=${entry.source_package} ${name}=${version}: `
        + 'the retired backport is still installed; the image must ship Debian\'s own package');
    }
    if (!system.atLeast(version, entry.debian_fixed_version)) {
      throw new Error(`TOYBACO_POSTIZ_OS_BACKPORT=BELOW_FIX source=${entry.source_package} ${name}=${version} `
        + `debian_fixed=${entry.debian_fixed_version}: ${name} lacks the Debian fix for ${entry.cves.join(', ')}`);
    }
    system.verifyClean(name);
    binaries[name] = { version, status, architecture: arch, at_or_above_debian_fixed: true, dpkg_verify: 'clean' };
  }
  return { source_package: entry.source_package, cves: [...entry.cves],
    debian_fixed_version: entry.debian_fixed_version, binaries };
}

function dpkgSystem() {
  const filters = dpkgPathFilters();
  return {
    query: name => ({ version: dpkgField(name, 'Version'), status: dpkgField(name, 'Status'),
      architecture: dpkgField(name, 'Architecture') }),
    atLeast: (version, floor) => {
      const compared = spawnSync('dpkg', ['--compare-versions', version, 'ge', floor], { encoding: 'utf8', timeout: 60000 });
      assert.ok(compared.status === 0 || compared.status === 1,
        `dpkg --compare-versions ${version} ge ${floor} failed: ${(compared.stderr || '').trim()}`);
      return compared.status === 0;
    },
    verifyClean: name => dpkgVerifyClean(name, filters),
  };
}

function packageProof(pkg) {
  const stamp = JSON.parse(regularFile(stampPathFor(pkg.source_package)));
  validateStamp(stamp, pkg);
  const installed = verifyInstalled(pkg, stamp.architecture);
  return {
    source_package: pkg.source_package,
    cves: pkg.cves.map(c => c.cve),
    installed_fixed: pkg.installed_fixed,
    architecture: stamp.architecture,
    abi: installed.abi,
    binaries: installed.binaries,
    debs: stamp.debs,
  };
}

// The combined proof. `system` is injectable for the contract test; the image uses dpkg.
function buildProof(configBytes, { packageProofOf = packageProof, system = null } = {}) {
  const config = validateConfig(configBytes);
  const dpkg = system || (config.retired_backports.length ? dpkgSystem() : null);
  return {
    schema_version: 2,
    result: 'PASS',
    policy: POLICY,
    patch_config_sha256: sha256(configBytes),
    public_revision: process.env.TOYBACO_SOURCE_COMMIT || '',
    packages: config.packages.map(packageProofOf),
    retired: config.retired_backports.map(entry => verifyRetired(entry, config.runtime_base.architecture, dpkg)),
  };
}

const verify = configPath => buildProof(regularFile(configPath));

// The first line always counts what was checked: PASS when at least one binary was
// checked, NONE when the config named nothing to check (no backport, no retired one).
function summary(proof) {
  const retired = proof.retired || [];
  const checked = proof.packages.reduce((n, p) => n + Object.keys(p.binaries).length, 0)
    + retired.reduce((n, r) => n + Object.keys(r.binaries).length, 0);
  const head = `TOYBACO_POSTIZ_OS_BACKPORT=${checked > 0 ? 'PASS' : 'NONE'} backports=${proof.packages.length}`
    + ` retired=${retired.length} checked_binaries=${checked}`
    + (checked > 0 ? '' : ' nothing_checked=true');
  return [head,
    ...proof.packages.map(p =>
      `TOYBACO_POSTIZ_OS_BACKPORT=PASS ${p.source_package} ${Object.keys(p.binaries).map(n => `${n}=${p.binaries[n].version}`).join(' ')}`
      + ` soname=${p.abi.soname} elf_soname=${p.abi.elf_soname} arch=${p.architecture}`),
    ...retired.map(r =>
      `TOYBACO_POSTIZ_OS_BACKPORT=RETIRED ${r.source_package} ${Object.keys(r.binaries).map(n => `${n}=${r.binaries[n].version}`).join(' ')}`
      + ` debian_fixed=${r.debian_fixed_version} unmodified=true cves=${r.cves.join(',')}`),
  ].join('\n');
}

// Every binary of the base must be the exact reviewed prior version. Another version
// (a Debian point release or security upload pulled by apt-get upgrade, or another base
// image) fails closed and lists every binary's version, for a new review: rebase the
// backport on the new Debian source, or retire it when Debian ships the fix
// (docs/postiz-os-backport-policy.md). No other version is accepted, from a table or a
// range, and nothing is installed over it.
function assertReviewedBase(pkg, versionOf) {
  const observed = pkg.binary_packages.map(name => [name, versionOf(name)]);
  const moved = observed.filter(([, version]) => version !== pkg.installed_prior);
  if (moved.length === 0) return observed;
  throw new Error(`TOYBACO_POSTIZ_OS_BACKPORT=BASE_MOVED source=${pkg.source_package} `
    + `${observed.map(([name, version]) => `${name}=${version}`).join(' ')} reviewed_prior=${pkg.installed_prior}: `
    + `${moved.map(([name, version]) => `base ${name} is ${version}`).join(', ')}, not the reviewed ${pkg.installed_prior}; `
    + 'review the backport before rebuilding (rebase it on the new Debian source, or retire it when Debian ships the fix)');
}

function install(outDir, configPath) {
  assert.equal(process.getuid(), 0, '--install must run as root during the image build');
  const config = validateConfig(regularFile(configPath));
  const stampBytes = regularFile(path.join(outDir, 'build-stamp.json'));
  const stamp = JSON.parse(stampBytes);
  const pkg = packageBySource(config, stamp.source_package);
  validateStamp(stamp, pkg);
  // Fail closed when the base no longer carries the reviewed vulnerable version.
  assertReviewedBase(pkg, name => dpkgField(name, 'Version'));
  const debs = stamp.debs;
  const debPaths = [];
  for (const name of pkg.binary_packages) {
    const deb = path.join(outDir, debs[name].file);
    assert.equal(sha256(regularFile(deb)), debs[name].sha256, `rebuilt ${name} .deb bytes differ from the stamp`);
    assert.equal(run('dpkg-deb', ['-f', deb, 'Package']).trim(), name);
    assert.equal(run('dpkg-deb', ['-f', deb, 'Version']).trim(), pkg.installed_fixed);
    debPaths.push(deb);
  }
  run('dpkg', ['-i', ...debPaths]);
  fs.mkdirSync(STAMP_DIR, { recursive: true, mode: 0o755 });
  const saved = stampPathFor(pkg.source_package);
  fs.writeFileSync(saved, stampBytes, { mode: 0o444 });
  fs.chmodSync(saved, 0o444);
  return packageProof(pkg);
}

// The accepted command lines. Exported so contract tests can check generated
// invocations (Dockerfile, publisher workflow) against the real parser.
function parseCli(args) {
  if (args[0] === '--install' && args.length === 3) return { mode: 'install', outDir: args[1], config: args[2] };
  if (args[0] === 'verify' && args.length === 2) return { mode: 'verify', config: args[1] };
  throw new Error('usage: verify-os-backport.cjs [--install <build-out-dir> <config.json> | verify <config.json>]');
}

module.exports = { POLICY, STAMP_DIR, ELF_MACHINE, stampPathFor, validateConfig, validateStamp, verifyLibrary,
  verifyRetired, buildProof, summary, readElf, dpkgPathFilters, excludedByDpkg, assertReviewedBase, parseCli };

if (require.main === module) {
  let cli;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(64);
  }
  try {
    if (cli.mode === 'install') {
      console.error(summary({ packages: [install(cli.outDir, cli.config)], retired: [] }));
    } else {
      const proof = verify(cli.config);
      process.stdout.write(JSON.stringify(proof, null, 2) + '\n');
      console.error(summary(proof));
    }
  } catch (error) {
    console.error(`OS backport runtime verification rejected: ${error.message}`);
    process.exitCode = 1;
  }
}
