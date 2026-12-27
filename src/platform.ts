type Device = Pick<Navigator, "userAgent" | "maxTouchPoints">;

/** Whether this is an iPhone or iPad. An iPad says it's a Mac, but no Mac has a touch screen. */
export function isIos({ userAgent, maxTouchPoints }: Device): boolean {
  return /iPhone|iPad|iPod/.test(userAgent) || (userAgent.includes("Macintosh") && maxTouchPoints > 1);
}

/** Whether this is Safari on an iPhone, or an app it put on the Home Screen. Other browsers there have location settings of their own. */
export function isIphoneSafari({ userAgent }: Device): boolean {
  return userAgent.includes("iPhone") && !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|DuckDuckGo|GSA\//.test(userAgent);
}
