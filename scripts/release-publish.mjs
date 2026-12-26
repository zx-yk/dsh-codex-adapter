// Small transport helpers shared by the local release command and Actions.
import { setTimeout as delay } from 'node:timers/promises';
import { verifyDownload } from './release-artifact.mjs';

async function checked(response, label) {
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status} ${response.statusText}`);
  return response;
}

export async function npmTarball({ name, version }, request = fetch) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`;
  const response = await request(url, { cache: 'no-store' });
  if (response.status === 404) return null;
  const { dist } = await (await checked(response, 'npm lookup')).json();
  const tarball = await checked(await request(dist.tarball), 'npm download');
  return Buffer.from(await tarball.arrayBuffer());
}

export async function publishNpm(pkg, expected, publish, existing, read = npmTarball) {
  let bytes = existing;
  if (!bytes) {
    await publish();
    // A newly published version can take a few seconds to reach the read endpoint.
    for (const ms of [0, 1000, 2000, 5000, 10000]) {
      if (ms) await delay(ms);
      bytes = await read(pkg);
      if (bytes) break;
    }
    if (!bytes) throw new Error(`npm has not returned ${pkg.name}@${pkg.version} yet`);
  }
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
        release = await api(`${root}/${release.id}`, { method: 'PATCH', json: { draft: false } });
      }
      if (release.draft || release.tag_name !== tag) throw new Error(`GitHub did not publish ${tag}`);
      verifyDownload(`GitHub Release ${tag}`, await download(), expected);
    },
  };
}
