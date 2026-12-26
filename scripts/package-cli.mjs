// On Windows a package manager is normally a .cmd shim, sometimes in a
// different installation from node.exe. Run its JavaScript entry point directly.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';

export function packageCli(name = 'npm', { platform = process.platform, env = process.env, node = process.execPath } = {}) {
  if (name !== 'npm' && name !== 'pnpm') throw new Error('expected npm or pnpm');
  const entry = name === 'npm' ? /^npm-cli\.js$/i : /^pnpm\.[cm]?js$/i;
  const cli = env.npm_execpath;
  if (cli && entry.test(basename(cli)) && existsSync(cli)) return [node, cli];
  if (platform !== 'win32') return [name];

  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const exe = join(dir, name + '.exe');
    if (existsSync(exe)) return [exe];
    const shim = join(dir, name + '.cmd');
    if (!existsSync(shim)) continue;
    for (const [, rel] of readFileSync(shim, 'utf8').matchAll(/%~dp0([^"\r\n]+?\.[cm]?js)"/gi)) {
      const path = join(dir, rel.replaceAll('\\', '/'));
      if (entry.test(basename(path)) && existsSync(path)) return [node, path];
    }
  }
  const bundled = join(dirname(node), 'node_modules', name, 'bin', name === 'npm' ? 'npm-cli.js' : 'pnpm.cjs');
  if (existsSync(bundled)) return [node, bundled];
  throw new Error(`Cannot find ${name} on PATH or next to ${node}`);
}

export function runPackage(name, args, options) {
  const [cmd, ...prefix] = packageCli(name);
  return execFileSync(cmd, [...prefix, ...args], options);
}

// setup-node normally supplies this mapping. A local token-only invocation
// without a user config needs the same mapping just for npm publish.
export function withPublishConfig(env, publish, home = homedir()) {
  if (!env.NODE_AUTH_TOKEN || env.NPM_CONFIG_USERCONFIG || env.npm_config_userconfig || existsSync(join(home, '.npmrc'))) {
    return publish(env);
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-publish-'));
  const file = join(dir, '.npmrc');
  try {
    writeFileSync(file, '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n');
    return publish({ ...env, NPM_CONFIG_USERCONFIG: file });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
