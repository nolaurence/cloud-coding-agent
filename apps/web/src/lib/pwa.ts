export const IOS_INSTALL_DISMISSED_KEY = "cca-ios-install-dismissed";

export interface PwaEnvInput {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  displayModeStandalone?: boolean;
}

export interface PwaEnvironment {
  isIos: boolean;
  isIosSafari: boolean;
  isIosSupportedBrowser: boolean;
  isStandalone: boolean;
  shouldShowIosInstallHint: boolean;
}

const IOS_UA_PATTERN = /iPhone|iPad|iPod/i;
const IOS_NON_SAFARI_PATTERN = /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|MicroMessenger|QQ\/|Weibo|Baidu|UCBrowser/i;
const IOS_ALT_A2HS_BROWSER_PATTERN = /CriOS|EdgiOS/i;

export function detectPwaEnvironment(input: PwaEnvInput): PwaEnvironment {
  const ua = input.userAgent || "";
  const isIpadDesktopMode =
    (input.platform === "MacIntel" || /Macintosh/i.test(ua)) && (input.maxTouchPoints ?? 0) > 1;
  const isIos = IOS_UA_PATTERN.test(ua) || isIpadDesktopMode;
  const isIosSafari = isIos && /Safari/i.test(ua) && !IOS_NON_SAFARI_PATTERN.test(ua);
  const isIosSupportedBrowser = isIosSafari || (isIos && IOS_ALT_A2HS_BROWSER_PATTERN.test(ua));
  const isStandalone = Boolean(input.standalone || input.displayModeStandalone);

  return {
    isIos,
    isIosSafari,
    isIosSupportedBrowser,
    isStandalone,
    shouldShowIosInstallHint: isIos && !isStandalone,
  };
}

export function getBrowserPwaEnvironment(): PwaEnvironment {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return {
      isIos: false,
      isIosSafari: false,
      isIosSupportedBrowser: false,
      isStandalone: false,
      shouldShowIosInstallHint: false,
    };
  }
  const nav = navigator as Navigator & { standalone?: boolean };
  const displayModeStandalone =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;

  return detectPwaEnvironment({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone: nav.standalone,
    displayModeStandalone,
  });
}

export function readIosInstallDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(IOS_INSTALL_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissIosInstallHint(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(IOS_INSTALL_DISMISSED_KEY, "1");
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}
