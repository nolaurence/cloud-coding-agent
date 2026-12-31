import { useEffect, useState, useSyncExternalStore } from "react";
import { Pause, Play, Square, Volume2 } from "lucide-react";
import { READ_ALOUD_SPEEDS, readAloudController } from "../../lib/readAloud";
import { ComposerBannerAttachment } from "./ComposerPrimitives";

function VoiceWaveform({ level }: { level: number }) {
  const weights = [0.45, 0.8, 1, 0.65, 0.9, 0.5];
  return (
    <div className="flex h-4 w-11 items-center justify-center gap-0.5" aria-hidden="true">
      {weights.map((weight, index) => {
        const height = Math.max(3, Math.round(3 + level * weight * 12));
        return (
          <span
            key={index}
            className="w-0.5 rounded-full bg-info transition-[height] duration-100"
            style={{ height }}
          />
        );
      })}
    </div>
  );
}

/** 对齐 t3code-chinese ReadAloudBar：作为 ComposerBanner.Attachment 附着停靠在输入框上方。 */
export function ReadAloudBar({ className }: { className?: string }) {
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const shown = state.status === "playing" || state.status === "paused";
  const [level, setLevel] = useState(0);

  useEffect(
    () => (shown ? readAloudController.subscribeLevel(setLevel) : undefined),
    [shown],
  );

  useEffect(() => {
    if (!shown) return;
    const pauseForMedia = () => readAloudController.pause();
    document.addEventListener("play", pauseForMedia, true);
    return () => document.removeEventListener("play", pauseForMedia, true);
  }, [shown]);

  if (!shown) return null;

  const paused = state.status === "paused";
  const progress =
    state.totalChunks > 1 ? ` · ${state.chunkIndex + 1}/${state.totalChunks}` : "";

  return (
    <ComposerBannerAttachment className={className}>
      <div
        role="toolbar"
        aria-label="语音朗读控制"
        className="flex items-center justify-between gap-2 text-xs text-popover-foreground"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            aria-label={paused ? "继续朗读" : "暂停朗读"}
            title={paused ? "继续朗读" : "暂停朗读"}
            onClick={() => (paused ? readAloudController.resume() : readAloudController.pause())}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-accent"
          >
            {paused ? (
              <Play className="size-3.5 fill-current" />
            ) : (
              <Pause className="size-3.5 fill-current" />
            )}
          </button>
          <Volume2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 truncate font-medium">
            {paused ? "已暂停朗读" : "正在朗读"}
            {state.label ? ` · ${state.label}` : ""}
            <span className="font-normal tabular-nums text-muted-foreground">{progress}</span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <VoiceWaveform level={paused ? 0 : level} />
          <select
            aria-label="朗读倍速"
            value={String(state.speed)}
            onChange={(event) => readAloudController.setSpeed(Number(event.target.value))}
            className="h-6 rounded-md border border-transparent bg-transparent px-1 text-xs tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:border-ring focus:outline-none"
          >
            {READ_ALOUD_SPEEDS.map((speed) => (
              <option key={speed} value={String(speed)}>
                {speed}×
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="停止朗读"
            title="停止朗读"
            onClick={() => readAloudController.stop()}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Square className="size-3 fill-current" />
          </button>
        </div>
      </div>
    </ComposerBannerAttachment>
  );
}
