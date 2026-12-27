import { expect, test } from "vitest";
import { isIos, isIphoneSafari } from "./platform";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const CHROME = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";

test.each([
  ["Safari", `${IPHONE} Version/26.0 Mobile/15E148 Safari/604.1`, 5, true, true],
  ["an app on the Home Screen", `${IPHONE} Mobile/15E148`, 5, true, true],
  ["Chrome on an iPhone", `${IPHONE} CriOS/143.0.0.0 Mobile/15E148 Safari/604.1`, 5, true, false],
  ["an iPad", MAC, 5, true, false],
  ["a Mac", MAC, 0, false, false],
  ["Chrome on Android", CHROME, 5, false, false],
])("knows %s", (_, userAgent, maxTouchPoints, ios, safari) => {
  expect(isIos({ userAgent, maxTouchPoints })).toBe(ios);
  expect(isIphoneSafari({ userAgent, maxTouchPoints })).toBe(safari);
});
