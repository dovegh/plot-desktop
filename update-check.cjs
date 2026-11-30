// Is there a newer Plot than this one, and where is it?
//
// Windows updates itself through electron-updater. A Mac can't: macOS only lets an app replace
// itself when both versions carry an Apple Developer ID signature, and Plot's Mac build doesn't
// have one yet. So on a Mac this does the next best thing — finds the newest release on GitHub
// and the right .dmg for this machine, so the app can offer it in one click.
//
// Kept free of Electron so it can be run and tested with plain Node.

const REPO = 'dovegh/plot-desktop';

/** "1.0.12" > "1.0.9", which plain string comparison gets wrong. */
function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * The newest release, if it is newer than `current` and has a disk image for this Mac.
 * `arch` is process.arch: 'arm64' for Apple Silicon, 'x64' for Intel.
 * Resolves to null when there is nothing to offer — or when GitHub can't be reached, which is
 * not worth troubling anyone about.
 */
async function macUpdate(current, arch, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'Plot-desktop' },
    });
    if (!res.ok) return null;
    const rel = await res.json();
    const version = String(rel.tag_name || '').replace(/^v/, '');
    if (!version || !newer(version, current)) return null;
    const want = arch === 'arm64' ? '-arm64.dmg' : '-x64.dmg';
    const asset = (rel.assets || []).find((a) => typeof a.name === 'string' && a.name.endsWith(want));
    if (!asset) return null; // the Mac build for this release isn't published yet
    return { version, url: asset.browser_download_url, name: asset.name, size: asset.size };
  } catch {
    return null;
  }
}

module.exports = { macUpdate, newer };
