// Client-side audio helpers: recorder MIME selection and splitting large files
// into pieces that fit under Vercel's 4.5 MB request body limit.

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 4 * 1000 * 1000;

const SAMPLE_RATE = 16000;
const CHUNK_SECONDS = 120; // 16 kHz mono 16-bit -> ~3.84 MB
const DIRECT_EXTENSIONS = /\.(flac|mp3|mp4|mpeg|mpga|m4a|ogg|wav|webm)$/i;

export type AudioPart = { blob: Blob; name: string };

export function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4;codecs=mp4a.40.2",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  return candidates.find((t) => MediaRecorder.isTypeSupported?.(t));
}

export function extensionFor(mimeType: string): string {
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("mp4")) return "m4a";
  return "webm";
}

export async function prepareFile(file: File): Promise<AudioPart[]> {
  if (file.size <= MAX_UPLOAD_BYTES && DIRECT_EXTENSIONS.test(file.name)) {
    return [{ blob: file, name: file.name }];
  }

  // decodeAudioData resamples to the context's sample rate.
  const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const audio = await context.decodeAudioData(await file.arrayBuffer());

  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) =>
    audio.getChannelData(i),
  );
  const mono = new Float32Array(audio.length);
  for (const channel of channels) {
    for (let i = 0; i < mono.length; i++) mono[i] += channel[i] / channels.length;
  }

  const parts: AudioPart[] = [];
  let start = 0;
  while (start < mono.length) {
    let end = Math.min(start + CHUNK_SECONDS * SAMPLE_RATE, mono.length);
    if (end < mono.length) end = quietestPoint(mono, end);
    parts.push({
      blob: encodeWav(mono.subarray(start, end)),
      name: `part-${parts.length + 1}.wav`,
    });
    start = end;
  }
  return parts;
}

// Cut at the quietest 100 ms within the last 5 seconds to avoid splitting words.
function quietestPoint(samples: Float32Array, end: number): number {
  const frame = SAMPLE_RATE / 10;
  let best = end;
  let bestEnergy = Infinity;
  for (let pos = end - 5 * SAMPLE_RATE; pos + frame <= end; pos += frame) {
    let energy = 0;
    for (let i = pos; i < pos + frame; i++) energy += samples[i] * samples[i];
    if (energy < bestEnergy) {
      bestEnergy = energy;
      best = pos + frame / 2;
    }
  }
  return best;
}

function encodeWav(samples: Float32Array): Blob {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([view], { type: "audio/wav" });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoking immediately can cancel the download on Safari.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
