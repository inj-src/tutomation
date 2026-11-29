/**
 * The teacher's settings, in `chrome.storage.local`. Only the side panel's
 * controls change them: the driver can read yolo mode but has no way to turn it on.
 */
const YOLO = "yolo-mode"

/** Yolo mode: approve clean grades without showing the review dialog. */
export async function yoloMode() {
  return (await browser.storage.local.get(YOLO))[YOLO] === true
}

export async function setYoloMode(on: boolean) {
  await browser.storage.local.set({ [YOLO]: on })
}

/** Calls `listener` with yolo mode now and whenever it changes. */
export function watchYoloMode(listener: (on: boolean) => void) {
  void yoloMode().then(listener)
  const onChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area === "local" && YOLO in changes) listener(changes[YOLO]!.newValue === true)
  }
  browser.storage.onChanged.addListener(onChanged)
  return () => browser.storage.onChanged.removeListener(onChanged)
}
