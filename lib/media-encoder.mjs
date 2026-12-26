import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveMediaPython } from './python-runtime.mjs';

const execute = promisify(execFile);
const projectRoot = fileURLToPath(new URL('../',import.meta.url));

// Use the same local encoder for rendering and small phone review copies.
// Never install a codec or fetch a binary while serving a review request.
export async function mediaEncoder({signal,timeout=4000}={}) {
  signal?.throwIfAborted();
  if (process.env.DOUFENG_FFMPEG) return process.env.DOUFENG_FFMPEG;
  try {
    const py=resolveMediaPython({projectRoot});
    const {stdout}=await execute(py,['-c','import imageio_ffmpeg as f;print(f.get_ffmpeg_exe())'],
      {cwd:projectRoot,windowsHide:true,signal,timeout,maxBuffer:8192});
    return stdout.trim()||'ffmpeg';
  } catch {
    signal?.throwIfAborted();
    return 'ffmpeg';
  }
}
