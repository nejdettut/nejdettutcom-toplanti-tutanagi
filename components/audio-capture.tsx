"use client";

import { useEffect, useRef, useState } from "react";
import { AlertCircle, Download, Loader2, Mic, RotateCcw, Square, Upload } from "lucide-react";
import {
  MAX_FILE_BYTES,
  downloadBlob,
  extensionFor,
  pickMimeType,
  prepareFile,
  type AudioPart,
} from "@/lib/audio";

type Props = {
  onTranscript: (text: string) => void;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
};

const BTN_OUTLINE =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white/70 px-3 py-1.5 text-xs font-medium text-slate-900 shadow-sm backdrop-blur transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900/60 dark:text-slate-100 dark:hover:bg-slate-900";

const BTN_DANGER =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-500/50 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-700 shadow-sm transition hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:text-rose-300";

// A recording is split into standalone segments so that each upload stays well
// under Vercel's 4.5 MB body limit, however long the meeting is.
const SEGMENT_MAX_BYTES = 3 * 1000 * 1000;
const SEGMENT_MAX_MS = 4 * 60 * 1000;
const RECORDING_BITRATE = 32_000;

type Phase = "idle" | "starting" | "recording" | "preparing";

class TranscribeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function fmtTime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function micErrorMessage(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Mikrofon izni verilmedi. Adres çubuğundaki site ayarlarından (iPhone'da Ayarlar > Safari > Mikrofon) izin verip tekrar dene.";
  }
  if (name === "NotFoundError") return "Mikrofon bulunamadı. Bir mikrofon bağlayıp tekrar dene.";
  if (name === "NotReadableError") {
    return "Mikrofon açılamadı. Başka bir uygulama kullanıyor olabilir.";
  }
  return "Kayıt başlatılamadı. Sayfayı Chrome veya Safari'de açıp tekrar dene.";
}

async function requestTranscript(part: AudioPart): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const form = new FormData();
    form.set("audio", part.blob, part.name);
    form.set("language", "tr");
    let res: Response;
    try {
      res = await fetch("/api/transcribe", { method: "POST", body: form });
    } catch {
      throw new TranscribeError("Transkripsiyon servisine ulaşılamadı. İnternet bağlantını kontrol et.", 0);
    }
    const data = (await res.json().catch(() => ({}))) as {
      text?: string;
      error?: string;
      retryAfter?: number;
    };
    if (res.ok && data.text) return data.text;
    // Short-term limit of the speech service: wait and retry.
    if (res.status === 429 && data.retryAfter && attempt < 2) {
      await new Promise((r) => setTimeout(r, data.retryAfter! * 1000));
      continue;
    }
    const fallback =
      res.status === 413 ? "Ses parçası sunucu için çok büyük." : "Ses yazıya çevrilemedi.";
    throw new TranscribeError(data.error || fallback, res.status);
  }
}

export function AudioCapture({ onTranscript, disabled, onBusyChange }: Props) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [pending, setPending] = useState(0);
  const [uploading, setUploading] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queueRef = useRef<AudioPart[]>([]);
  const uploadingRef = useRef(false);
  const gotTextRef = useRef(false);
  const mountedRef = useRef(true);
  const onTranscriptRef = useRef(onTranscript);

  useEffect(() => {
    onTranscriptRef.current = onTranscript;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopRecording();
    };
  }, []);

  const active = phase !== "idle" || pending > 0;

  useEffect(() => {
    onBusyChange?.(phase !== "idle" || uploading);
  }, [phase, uploading, onBusyChange]);

  useEffect(() => {
    if (!active) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);

  // Uploads queued parts one by one, in order. A failed part stays in the queue
  // so the user can retry or download it.
  async function processQueue() {
    if (uploadingRef.current) return;
    uploadingRef.current = true;
    setUploading(true);
    setError(null);
    while (queueRef.current.length > 0 && mountedRef.current) {
      try {
        onTranscriptRef.current(await requestTranscript(queueRef.current[0]));
        gotTextRef.current = true;
      } catch (err) {
        const e = err as TranscribeError;
        // 422 = no speech in this part; skip it.
        if (e.status !== 422) {
          setError(e.message);
          break;
        }
        if (queueRef.current.length === 1 && !gotTextRef.current) setError(e.message);
      }
      queueRef.current.shift();
      setPending(queueRef.current.length);
    }
    uploadingRef.current = false;
    setUploading(false);
  }

  function enqueue(parts: AudioPart[]) {
    queueRef.current.push(...parts);
    setPending(queueRef.current.length);
    void processQueue();
  }

  function startSegment(stream: MediaStream, index: number): MediaRecorder {
    const mimeType = pickMimeType();
    const rec = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: RECORDING_BITRATE,
    });
    const chunks: Blob[] = [];
    let bytes = 0;
    const segmentStart = Date.now();
    rec.ondataavailable = (e) => {
      if (!e.data || e.data.size === 0) return;
      chunks.push(e.data);
      bytes += e.data.size;
      const full = bytes >= SEGMENT_MAX_BYTES || Date.now() - segmentStart >= SEGMENT_MAX_MS;
      if (full && recorderRef.current === rec && rec.state === "recording") {
        // Start the next segment before stopping this one so nothing is lost.
        recorderRef.current = startSegment(stream, index + 1);
        rec.stop();
      }
    };
    rec.onstop = () => {
      // Recorder stopped by the browser itself (e.g. a phone call).
      if (recorderRef.current === rec) stopRecording();
      if (!mountedRef.current) return;
      const type = rec.mimeType || chunks[0]?.type || "audio/webm";
      const blob = new Blob(chunks, { type });
      if (blob.size === 0) {
        if (index === 1) setError("Kayıt boş görünüyor. Mikrofonunu kontrol edip tekrar dene.");
        return;
      }
      enqueue([{ blob, name: `recording-${index}.${extensionFor(type)}` }]);
    };
    rec.start(1000);
    return rec;
  }

  async function startRecording() {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("Bu tarayıcı ses kaydını desteklemiyor. Sayfayı güncel Chrome veya Safari'de aç.");
      return;
    }
    setPhase("starting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (!mountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      gotTextRef.current = false;
      recorderRef.current = startSegment(stream, 1);
      const startedAt = Date.now();
      setElapsed(0);
      intervalRef.current = setInterval(() => setElapsed(Date.now() - startedAt), 500);
      setPhase("recording");
      // Keeps phone screens on; recording stops on iOS when the screen locks.
      const wakeLock = (navigator as Navigator & {
        wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
      }).wakeLock;
      wakeLock
        ?.request("screen")
        .then((lock) => {
          if (recorderRef.current) wakeLockRef.current = lock;
          else void lock.release();
        })
        .catch(() => {});
    } catch (err) {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      setError(micErrorMessage(err));
      setPhase("idle");
    }
  }

  function stopRecording() {
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== "inactive") rec.stop();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (intervalRef.current) clearInterval(intervalRef.current);
    intervalRef.current = null;
    void wakeLockRef.current?.release().catch(() => {});
    wakeLockRef.current = null;
    setPhase("idle");
  }

  async function onFileChosen(e: React.ChangeEvent<HTMLInputElement>) {
    setError(null);
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size === 0) {
      setError("Boş dosya.");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError("Dosya 25 MB'tan büyük olamaz.");
      return;
    }
    setPhase("preparing");
    try {
      const parts = await prepareFile(file);
      gotTextRef.current = false;
      enqueue(parts);
    } catch {
      setError("Bu dosya tarayıcıda açılamadı. mp3, m4a veya wav biçiminde tekrar dene.");
    } finally {
      setPhase("idle");
    }
  }

  function discard() {
    queueRef.current = [];
    setPending(0);
    setError(null);
  }

  const busy = phase !== "idle" || pending > 0 || disabled;
  const failed = pending > 0 && !uploading;

  return (
    <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-950/50">
      <div className="flex flex-wrap items-center gap-2">
        {phase === "recording" ? (
          <button type="button" onClick={stopRecording} className={BTN_DANGER}>
            <Square className="size-3.5 fill-current" /> Durdur · {fmtTime(elapsed)}
          </button>
        ) : (
          <button
            type="button"
            onClick={startRecording}
            disabled={busy}
            className={BTN_OUTLINE}
          >
            <Mic className="size-3.5" /> Mikrofondan kaydet
          </button>
        )}
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={busy}
          className={BTN_OUTLINE}
        >
          <Upload className="size-3.5" /> Ses dosyası yükle
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,.mp3,.m4a,.mp4,.wav,.webm,.ogg,.flac,.aac"
          className="hidden"
          onChange={onFileChosen}
        />
        {uploading || phase === "preparing" ? (
          <span role="status" className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
            <Loader2 className="size-3.5 animate-spin" />
            {phase === "preparing"
              ? "Dosya hazırlanıyor…"
              : pending > 1
                ? `Yazıya çevriliyor… (${pending} parça kaldı)`
                : "Yazıya çevriliyor…"}
          </span>
        ) : null}
      </div>
      {error ? (
        <div
          role="alert"
          className="flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300"
        >
          <AlertCircle className="mt-0.5 size-3 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}
      {failed ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void processQueue()} className={BTN_OUTLINE}>
            <RotateCcw className="size-3.5" /> Tekrar dene
          </button>
          <button
            type="button"
            onClick={() => queueRef.current.forEach((p) => downloadBlob(p.blob, p.name))}
            className={BTN_OUTLINE}
          >
            <Download className="size-3.5" /> Sesi indir
          </button>
          <button type="button" onClick={discard} className={BTN_OUTLINE}>
            Vazgeç
          </button>
        </div>
      ) : null}
      <p className="text-[11px] text-slate-500 dark:text-slate-400">
        Groq Whisper · dosya en fazla 25 MB · uzun kayıtlar otomatik parçalanır · kayıt sırasında
        ekranı açık tut.
      </p>
    </div>
  );
}
