export const READ_ALOUD_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export type ReadAloudStatus = "idle" | "playing" | "paused";

export interface ReadAloudSnapshot {
  readonly status: ReadAloudStatus;
  readonly id: string | null;
  readonly label: string | null;
  readonly speed: number;
  readonly supported: boolean;
  readonly chunkIndex: number;
  readonly totalChunks: number;
}

const SPEED_STORAGE_KEY = "cca:read-aloud-speed";

function readSavedSpeed(): number {
  if (typeof window === "undefined") return 1;
  try {
    const raw = Number(window.localStorage.getItem(SPEED_STORAGE_KEY));
    if (READ_ALOUD_SPEEDS.includes(raw as (typeof READ_ALOUD_SPEEDS)[number])) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 1;
}

function saveSpeed(speed: number) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SPEED_STORAGE_KEY, String(speed));
  } catch {
    // ignore storage errors
  }
}

/** 清理 Markdown 语法噪声，仅保留适合自然朗读的正文文本。 */
export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " 代码块已省略。")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\|/g, " ")
    .replace(/\r?\n+/g, "。")
    .replace(/\s+/g, " ")
    .replace(/。{2,}/g, "。")
    .trim();
}

/** 按自然标点切分为短句，避免浏览器 SpeechSynthesis 播放长文本时被静默截断。 */
export function splitSpeechChunks(text: string, maxChunkLength = 180): string[] {
  const cleaned = stripMarkdownForSpeech(text);
  if (!cleaned) return [];
  const rawSentences = cleaned.split(/(?<=[。！？；.!?;])/u).map((part) => part.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buffer = "";
  for (const sentence of rawSentences) {
    if (sentence.length > maxChunkLength) {
      if (buffer) {
        chunks.push(buffer);
        buffer = "";
      }
      for (let start = 0; start < sentence.length; start += maxChunkLength) {
        chunks.push(sentence.slice(start, start + maxChunkLength));
      }
      continue;
    }
    if (buffer && buffer.length + sentence.length + 1 > maxChunkLength) {
      chunks.push(buffer);
      buffer = sentence;
    } else {
      buffer = buffer ? `${buffer} ${sentence}` : sentence;
    }
  }
  if (buffer) chunks.push(buffer);
  return chunks;
}

function detectSpeechLang(text: string): string {
  const cjkMatches = text.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
  return cjkMatches >= Math.min(4, text.length * 0.15) ? "zh-CN" : "en-US";
}

function isSpeechSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof SpeechSynthesisUtterance !== "undefined"
  );
}

class ReadAloudController {
  private listeners = new Set<() => void>();
  private levelListeners = new Set<(level: number) => void>();
  private chunks: string[] = [];
  private generation = 0;
  private levelTimer: number | null = null;
  private snapshot: ReadAloudSnapshot = {
    status: "idle",
    id: null,
    label: null,
    speed: readSavedSpeed(),
    supported: isSpeechSupported(),
    chunkIndex: 0,
    totalChunks: 0,
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  subscribeLevel = (listener: (level: number) => void): (() => void) => {
    this.levelListeners.add(listener);
    this.ensureLevelTicker();
    return () => {
      this.levelListeners.delete(listener);
      if (this.levelListeners.size === 0) this.stopLevelTicker();
    };
  };

  getSnapshot = (): ReadAloudSnapshot => this.snapshot;

  private emit() {
    for (const listener of this.listeners) listener();
  }

  private setSnapshot(patch: Partial<ReadAloudSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.ensureLevelTicker();
    this.emit();
  }

  private ensureLevelTicker() {
    if (typeof window === "undefined") return;
    const active = this.snapshot.status === "playing" && this.levelListeners.size > 0;
    if (!active) {
      this.stopLevelTicker();
      for (const listener of this.levelListeners) listener(0);
      return;
    }
    if (this.levelTimer !== null) return;
    let phase = 0;
    this.levelTimer = window.setInterval(() => {
      phase += 0.55;
      const level = 0.25 + 0.55 * Math.abs(Math.sin(phase) * Math.cos(phase * 0.47));
      for (const listener of this.levelListeners) listener(level);
    }, 110);
  }

  private stopLevelTicker() {
    if (this.levelTimer !== null) {
      window.clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
  }

  start(id: string, text: string, label?: string): boolean {
    if (!isSpeechSupported()) return false;
    const chunks = splitSpeechChunks(text);
    if (chunks.length === 0) return false;
    this.stop();
    this.chunks = chunks;
    this.generation += 1;
    const gen = this.generation;
    this.setSnapshot({
      status: "playing",
      id,
      label: label ?? null,
      chunkIndex: 0,
      totalChunks: chunks.length,
    });
    this.speakFrom(0, gen);
    return true;
  }

  private speakFrom(index: number, gen: number) {
    if (gen !== this.generation) return;
    if (index >= this.chunks.length) {
      this.stop();
      return;
    }
    const text = this.chunks[index]!;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = this.snapshot.speed;
    utterance.lang = detectSpeechLang(text);
    utterance.onend = () => {
      if (gen !== this.generation) return;
      const nextIndex = index + 1;
      if (nextIndex >= this.chunks.length) {
        this.stop();
      } else {
        this.setSnapshot({ chunkIndex: nextIndex });
        this.speakFrom(nextIndex, gen);
      }
    };
    utterance.onerror = () => {
      if (gen !== this.generation) return;
      this.stop();
    };
    window.speechSynthesis.speak(utterance);
  }

  pause() {
    if (!isSpeechSupported() || this.snapshot.status !== "playing") return;
    window.speechSynthesis.pause();
    this.setSnapshot({ status: "paused" });
  }

  resume() {
    if (!isSpeechSupported() || this.snapshot.status !== "paused") return;
    window.speechSynthesis.resume();
    this.setSnapshot({ status: "playing" });
  }

  setSpeed(speed: number) {
    saveSpeed(speed);
    const wasPlaying = this.snapshot.status === "playing";
    const wasPaused = this.snapshot.status === "paused";
    const currentIndex = this.snapshot.chunkIndex;
    this.setSnapshot({ speed });
    if ((wasPlaying || wasPaused) && isSpeechSupported()) {
      this.generation += 1;
      const gen = this.generation;
      window.speechSynthesis.cancel();
      if (wasPlaying) {
        this.speakFrom(currentIndex, gen);
      }
    }
  }

  stop() {
    this.generation += 1;
    this.chunks = [];
    if (isSpeechSupported()) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore speech synthesis cancellation errors
      }
    }
    if (this.snapshot.status !== "idle" || this.snapshot.id !== null) {
      this.setSnapshot({
        status: "idle",
        id: null,
        label: null,
        chunkIndex: 0,
        totalChunks: 0,
      });
    }
  }

  stopForPrefix(prefix: string) {
    if (this.snapshot.id?.startsWith(prefix)) {
      this.stop();
    }
  }
}

export const readAloudController = new ReadAloudController();
