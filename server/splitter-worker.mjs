// The vocal splitter (Spleeter, run on this PC through sherpa-onnx) in its own thread: splitting a song takes
// seconds of CPU, and the server keeps answering everyone else meanwhile.
// In: { vocals, accompaniment } as workerData, then { id, left, right } (44.1 kHz). Out: { id, vocal } (16 kHz mono) or { id, error }.
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

const sherpa = createRequire(import.meta.url)('sherpa-onnx-node');
const splitter = new sherpa.OfflineSourceSeparation({
  model: { spleeter: { vocals: workerData.vocals, accompaniment: workerData.accompaniment }, numThreads: 2 },
});
const RATE = 44100;
const PIECE = 30 * RATE; // split 30 s at a time, so a long video doesn't need gigabytes
parentPort.postMessage({ ready: true });

parentPort.on('message', ({ id, left, right }) => {
  try {
    const resampler = new sherpa.LinearResampler(splitter.sampleRate, 16000);
    const parts = [];
    for (let at = 0; at < left.length; at += PIECE) {
      const l = left.subarray(at, at + PIECE);
      const r = right.subarray(at, at + PIECE);
      // back to the piece's own length (the splitter trims or pads the end), so pieces line up in time
      const mono = new Float32Array(l.length);
      if (l.length >= RATE) {
        // a last scrap under a second stays silent (too short to split)
        const [vl, vr] = splitter.process({ samples: [l, r], sampleRate: RATE }).stems[0]; // stems[0] is the vocal
        for (let i = 0; i < Math.min(mono.length, vl.length); i++) mono[i] = (vl[i] + vr[i]) / 2;
      }
      parts.push(at + PIECE >= left.length ? resampler.flush(mono) : resampler.resample(mono));
    }
    const vocal = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      vocal.set(p, o);
      o += p.length;
    }
    parentPort.postMessage({ id, vocal }, [vocal.buffer]);
  } catch (e) {
    parentPort.postMessage({ id, error: String(e?.message || e) });
  }
});
