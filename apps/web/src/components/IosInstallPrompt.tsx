import { useState } from "react";
import { PlusSquare, Share, Smartphone, X } from "lucide-react";
import {
  dismissIosInstallHint,
  getBrowserPwaEnvironment,
  readIosInstallDismissed,
} from "../lib/pwa";
import { BrandLogo } from "./BrandLogo";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function IosInstallGuideDialog({
  open,
  onOpenChange,
  isSafari,
  isSupportedBrowser,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isSafari: boolean;
  isSupportedBrowser: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <BrandLogo className="size-9 shrink-0 rounded-xl" />
            <div className="min-w-0 text-left">
              <DialogTitle>添加到 iPhone / iPad 主屏幕</DialogTitle>
              <DialogDescription className="mt-0.5 text-xs">
                添加后可像原生 App 一样全屏快速打开 Kloud Agent
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          {!isSupportedBrowser && (
            <div className="rounded-lg border border-amber-200/80 bg-amber-50/80 px-3 py-2 text-xs leading-5 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
              当前似乎处于内置浏览器中，请先点击右上角菜单选择「在 Safari 中打开」，再按以下步骤添加到主屏幕。
            </div>
          )}

          <ol className="space-y-2.5">
            <li className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                1
              </span>
              <div className="min-w-0 flex-1 text-xs leading-5">
                <div className="flex flex-wrap items-center gap-1 font-medium text-foreground">
                  <span>点击{isSafari ? "底部工具栏" : "地址栏右侧"}的</span>
                  <span className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[11px]">
                    <Share className="size-3 text-blue-500" aria-hidden="true" />
                    分享
                  </span>
                  <span>按钮</span>
                </div>
              </div>
            </li>
            <li className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                2
              </span>
              <div className="min-w-0 flex-1 text-xs leading-5">
                <div className="flex flex-wrap items-center gap-1 font-medium text-foreground">
                  <span>在菜单中向上滑动，选择</span>
                  <span className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[11px]">
                    <PlusSquare className="size-3 text-foreground" aria-hidden="true" />
                    添加到主屏幕
                  </span>
                </div>
              </div>
            </li>
            <li className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                3
              </span>
              <div className="min-w-0 flex-1 text-xs leading-5 text-foreground">
                点击右上角「添加」，即可从桌面图标一键全屏启动。
              </div>
            </li>
          </ol>

          <div className="flex justify-end pt-1">
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              知道了
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 仅在 iOS 浏览器（非独立主屏幕模式）且未被关闭时显示的轻量横幅。 */
export function IosInstallBanner() {
  const [env] = useState(getBrowserPwaEnvironment);
  const [dismissed, setDismissed] = useState(readIosInstallDismissed);
  const [guideOpen, setGuideOpen] = useState(false);

  if (!env.shouldShowIosInstallHint || dismissed) return null;

  const dismiss = () => {
    dismissIosInstallHint();
    setDismissed(true);
  };

  return (
    <>
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/60 px-3 py-1.5 text-xs md:hidden">
        <Smartphone className="size-3.5 shrink-0 text-info-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-foreground">
          添加到主屏幕，体验全屏 App 模式
        </span>
        <button
          type="button"
          onClick={() => setGuideOpen(true)}
          className="shrink-0 rounded-full bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition-opacity active:opacity-80"
        >
          如何添加
        </button>
        <button
          type="button"
          aria-label="关闭添加到主屏幕提示"
          onClick={dismiss}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <IosInstallGuideDialog
        open={guideOpen}
        onOpenChange={setGuideOpen}
        isSafari={env.isIosSafari}
        isSupportedBrowser={env.isIosSupportedBrowser}
      />
    </>
  );
}
