export const BOT_BUBBLE_DELIMITER = "<<<MSG>>>";
export const MAX_BUBBLES_PER_TURN = 3;

function trailingPrefixLength(text: string, needle: string): number {
  const maxLen = Math.min(text.length, needle.length - 1);
  for (let len = maxLen; len >= 1; len -= 1) {
    if (text.endsWith(needle.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

export function stripBubbleDelimiters(text: string): string {
  return text.split(BOT_BUBBLE_DELIMITER).join("\n\n").trim();
}

export interface BubbleSplitterCallbacks {
  onDelta?: (delta: string) => void;
  onBubbleComplete?: (bubbleText: string, bubbleIndex: number) => void;
}

export class BubbleStreamSplitter {
  private readonly multiBubble: boolean;
  private readonly maxBubbles: number;
  private readonly callbacks: BubbleSplitterCallbacks;
  private pending = "";
  private currentBubble = "";
  private committedBubbles: string[] = [];
  private inFence = false;
  private lineStart = true;
  private fenceCandidate = "";

  constructor(
    options: {
      multiBubble?: boolean;
      maxBubbles?: number;
    } = {},
    callbacks: BubbleSplitterCallbacks = {},
  ) {
    this.multiBubble = options.multiBubble ?? true;
    this.maxBubbles = Math.max(1, options.maxBubbles ?? MAX_BUBBLES_PER_TURN);
    this.callbacks = callbacks;
  }

  get bubbles(): readonly string[] {
    return this.committedBubbles;
  }

  get activeBubbleText(): string {
    return this.currentBubble;
  }

  private updateFenceState(chunk: string): void {
    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;
      if (ch === "\n") {
        this.lineStart = true;
        this.fenceCandidate = "";
        continue;
      }
      if (this.lineStart) {
        if (ch === " " || ch === "\t") continue;
        if (ch === "`" || ch === "~") {
          this.fenceCandidate += ch;
          if (this.fenceCandidate === "```" || this.fenceCandidate === "~~~") {
            this.inFence = !this.inFence;
            this.lineStart = false;
            this.fenceCandidate = "";
          }
          continue;
        }
        this.lineStart = false;
        this.fenceCandidate = "";
      }
    }
  }

  private appendToCurrent(text: string): void {
    if (!text) return;
    let toEmit = text;
    if (!this.currentBubble) {
      toEmit = toEmit.replace(/^[\s\r\n]+/, "");
      if (!toEmit) return;
    }
    this.updateFenceState(toEmit);
    this.currentBubble += toEmit;
    this.callbacks.onDelta?.(toEmit);
  }

  private canSplitMore(): boolean {
    return this.multiBubble && this.committedBubbles.length < this.maxBubbles - 1;
  }

  push(chunk: string): void {
    if (!chunk) return;
    this.pending += chunk;

    while (this.pending.length > 0) {
      const idx = this.pending.indexOf(BOT_BUBBLE_DELIMITER);
      if (idx !== -1) {
        const before = this.pending.slice(0, idx);
        this.pending = this.pending.slice(idx + BOT_BUBBLE_DELIMITER.length);

        if (before) {
          this.appendToCurrent(before);
        }

        if (this.inFence) {
          this.appendToCurrent(BOT_BUBBLE_DELIMITER);
        } else if (this.canSplitMore() && this.currentBubble.trim()) {
          this.commitCurrentBubbleOnly();
        } else if (this.currentBubble.trim()) {
          this.appendToCurrent("\n\n");
        }
        continue;
      }

      const holdLen = trailingPrefixLength(this.pending, BOT_BUBBLE_DELIMITER);
      const safeEnd = this.pending.length - holdLen;
      if (safeEnd > 0) {
        const emit = this.pending.slice(0, safeEnd);
        this.pending = this.pending.slice(safeEnd);
        this.appendToCurrent(emit);
      }
      break;
    }
  }

  private commitCurrentBubbleOnly(emitCallback = true): void {
    const finalized = this.currentBubble.trim();
    this.currentBubble = "";
    this.inFence = false;
    this.lineStart = true;
    this.fenceCandidate = "";
    if (!finalized) return;
    const index = this.committedBubbles.length;
    this.committedBubbles.push(finalized);
    if (emitCallback) {
      this.callbacks.onBubbleComplete?.(finalized, index);
    }
  }

  /**
   * Flush any buffered text and commit the current bubble (e.g. before a tool call
   * starts or when a turn ends).
   */
  commitCurrent(emitCallback = true): void {
    if (this.pending) {
      const leftover = this.pending;
      this.pending = "";
      if (leftover !== BOT_BUBBLE_DELIMITER) {
        this.appendToCurrent(leftover);
      }
    }
    this.commitCurrentBubbleOnly(emitCallback);
  }

  finish(options: { emitCallback?: boolean } = {}): string[] {
    this.commitCurrent(options.emitCallback ?? true);
    return [...this.committedBubbles];
  }
}
