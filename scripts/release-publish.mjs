// Small transport helpers shared by the local release command and Actions.
import { setTimeout as delay } from 'node:timers/promises';
import { verifyDownload } from './release-artifact.mjs';

async function checked(response, label) {
  if (!response.ok) throw Object.assign(new Error(`${label}: HTTP ${response.status} ${response.statusText}`), { status: response.status });
  return response;
}

export async function npmTarball({ name, version }, request = fetch, signal) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`;
  const response = await request(url, { cache: 'no-store', signal });
  if (response.status === 404) return null;
  const { dist } = await (await checked(response, 'npm lookup')).json();
  const tarball = await checked(await request(dist.tarball, { cache: 'no-store', signal }), 'npm download');
  return Buffer.from(await tarball.arrayBuffer());
}

// Only a missing version at the first preflight lookup permits an upload.
// Once metadata exists, a missing archive is propagation lag, even if the
// next request hits a registry replica without the version metadata.
export async function readNpmRelease(pkg, { preflight = false, request = fetch, now = Date.now, sleep = delay, log = console.log } = {}) {
  const label = `${pkg.name}@${pkg.version}`;
  const timeout = 10 * 60_000;
  const deadline = now() + timeout;
  const signal = AbortSignal.timeout(timeout);
  let pause = 1000;
  while (now() < deadline) {
    let missing = 'metadata';
    try {
      const bytes = await npmTarball(pkg, request, signal);
      if (bytes || preflight) return bytes;
    } catch (err) {
      if (signal.aborted) break;
      if (err.status !== 404) throw err;
      missing = 'tarball';
      preflight = false;
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const wait = Math.min(pause, remaining);
    log(`npm ${label} ${missing} returned HTTP 404. Waiting ${Math.ceil(wait / 1000)}s (${Math.ceil(remaining / 1000)}s remaining).`);
    await sleep(wait);
    pause = Math.min(30_000, pause * 2);
  }
  throw new Error(`npm has not returned ${label} after 10 minutes. Retry with --resume --tarball <tested-file> and include --draft to finish the GitHub release.`);
}

export async function publishNpm(pkg, expected, publish, existing, read = readNpmRelease) {
  if (!existing) await publish();
  const bytes = existing ?? await read(pkg);
  verifyDownload(`npm ${pkg.name}@${pkg.version}`, bytes, expected);
}

export async function githubRelease({ repo, tag, token, filename }, request = fetch) {
  if (!token) throw new Error('set GH_TOKEN or GITHUB_TOKEN to stage a GitHub release');
  const root = `https://api.github.com/repos/${repo}/releases`;
  async function api(url, { method, json, upload, download } = {}) {
    const response = await request(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: download ? 'application/octet-stream' : 'application/vnd.github+json',
        'content-type': upload ? 'application/octet-stream' : 'application/json',
      },
      body: upload ?? JSON.stringify(json),
    });
    await checked(response, `GitHub ${method ?? 'GET'} ${url}`);
    return download ? Buffer.from(await response.arrayBuffer()) : response.json();
  }

  // The release-by-tag endpoint only finds public releases. The list also
  // includes drafts for callers with write access.
  let release;
  for (let page = 1; ; page++) {
    const batch = await api(`${root}?per_page=100&page=${page}`);
    release = batch.find(item => item.tag_name === tag);
    if (release || batch.length < 100) break;
  }
  let asset = release?.assets.find(item => item.name === filename);
  const download = () => api(`${root}/assets/${asset.id}`, { download: true });
  const existing = asset ? await download() : null;
  return {
    existing,
    async stage({ commit, notes, bytes, expected }) {
      if (!release) {
        release = await api(root, { method: 'POST', json: {
          tag_name: tag, target_commitish: commit, name: tag, body: notes, draft: true,
        } });
      }
      if (!asset) {
        const upload = release.upload_url.split('{')[0] + '?name=' + encodeURIComponent(filename);
        asset = await api(upload, { method: 'POST', upload: bytes });
      }
      verifyDownload(`GitHub ${tag}`, existing ?? await download(), expected);
      console.log(`${release.draft ? 'Draft' : 'Release'}: ${release.html_url}`);
    },
    async finish(expected) {
      if (release.draft) {
        // The npm readback may have taken minutes. Check the asset again
        // before making the draft public.
        verifyDownload(`GitHub draft ${tag}`, await download(), expected);
        release = await api(`${root}/${release.id}`, { method: 'PATCH', json: { draft: false } });
      }
      if (release.draft || release.tag_name !== tag) throw new Error(`GitHub did not publish ${tag}`);
      verifyDownload(`GitHub Release ${tag}`, await download(), expected);
    },
  };
}
