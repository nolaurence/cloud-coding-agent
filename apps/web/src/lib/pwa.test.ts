import assert from "node:assert/strict";
import test from "node:test";
import { detectPwaEnvironment } from "./pwa.js";

test("detects iPhone Safari outside standalone mode and shows install hint", () => {
  const env = detectPwaEnvironment({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
    standalone: false,
    displayModeStandalone: false,
  });

  assert.equal(env.isIos, true);
  assert.equal(env.isIosSafari, true);
  assert.equal(env.isIosSupportedBrowser, true);
  assert.equal(env.isStandalone, false);
  assert.equal(env.shouldShowIosInstallHint, true);
});

test("hides install hint when launched from iOS Home Screen standalone mode", () => {
  const env = detectPwaEnvironment({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
    platform: "iPhone",
    maxTouchPoints: 5,
    standalone: true,
  });

  assert.equal(env.isIos, true);
  assert.equal(env.isStandalone, true);
  assert.equal(env.shouldShowIosInstallHint, false);
});

test("detects iPadOS desktop-class Safari via MacIntel + touch points", () => {
  const env = detectPwaEnvironment({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
    platform: "MacIntel",
    maxTouchPoints: 5,
    standalone: false,
  });

  assert.equal(env.isIos, true);
  assert.equal(env.isIosSafari, true);
  assert.equal(env.shouldShowIosInstallHint, true);
});

test("distinguishes iOS in-app webviews (WeChat) from Safari", () => {
  const env = detectPwaEnvironment({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50",
    platform: "iPhone",
    maxTouchPoints: 5,
  });

  assert.equal(env.isIos, true);
  assert.equal(env.isIosSafari, false);
  assert.equal(env.isIosSupportedBrowser, false);
  assert.equal(env.shouldShowIosInstallHint, true);
});

test("does not show iOS hint on desktop browsers", () => {
  const env = detectPwaEnvironment({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
    platform: "MacIntel",
    maxTouchPoints: 0,
  });

  assert.equal(env.isIos, false);
  assert.equal(env.shouldShowIosInstallHint, false);
});
