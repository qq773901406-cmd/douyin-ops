import { stat } from 'node:fs/promises';

// Only for skipping identical background reads. Never use a file stamp for
// If-Match, approving a mutation, selecting a claim or declaring a job done.
async function stamp(paths) {
  if (!paths.length || paths.some(path => typeof path !== 'string' || !path)) return null;
  try {
    const files = await Promise.all(paths.map(async path => {
      let file;
      try { file = await stat(path, { bigint: true }); }
      catch (error) { if (error.code === 'ENOENT') return [path, 'missing']; throw error; }
      if (!file.isFile() || !file.ino || file.mtimeNs == null || file.ctimeNs == null) return null;
      return [path, file.dev, file.ino, file.birthtimeNs, file.ctimeNs, file.mtimeNs, file.size].map(String);
    }));
    return files.includes(null) ? null : JSON.stringify(files);
  } catch { return null; }
}

export class PollCheckpoint {
  #last;
  #generation = 0;
  constructor({ now = () => performance.now(), maxAgeMs = 30000 } = {}) {
    this.now = now;
    this.maxAgeMs = maxAgeMs;
  }

  clear() { ++this.#generation; this.#last = undefined; }

  async check(paths) {
    const generation = ++this.#generation, started = this.now();
    const before = await stamp(paths);
    const valid = generation === this.#generation && before && before === this.#last?.stamp &&
      started >= this.#last.at && started - this.#last.at < this.maxAgeMs;
    const value = valid ? this.#last.value : undefined;
    if (!valid && generation === this.#generation) this.#last = undefined;
    return { value, remember: async result => {
      if (!before || generation !== this.#generation) return;
      // A file replaced between the first probe and the snapshot must be
      // read again. A slower reader cannot cache over a newer observation.
      const after = await stamp(paths);
      if (generation !== this.#generation) return;
      this.#last = before === after ? { stamp: before, at: started, value: result } : undefined;
    } };
  }
}
