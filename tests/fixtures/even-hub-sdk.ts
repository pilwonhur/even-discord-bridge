// Stand-in for @evenrealities/even_hub_sdk 0.0.16 so app/src/main.ts can run in Node. Enum values are the SDK's.
export const AudioInputSource = { Glasses: 'glasses', Phone: 'phone' };
export const OsEventTypeList = { CLICK_EVENT: 0, SCROLL_TOP_EVENT: 1, SCROLL_BOTTOM_EVENT: 2, DOUBLE_CLICK_EVENT: 3, FOREGROUND_ENTER_EVENT: 4, FOREGROUND_EXIT_EVENT: 5 };
export const StartUpPageCreateResult = { success: 0, invalid: 1 };
class Box {
  constructor(data: object) {
    Object.assign(this, data);
  }
}
export { Box as CreateStartUpPageContainer, Box as RebuildPageContainer, Box as TextContainerProperty, Box as TextContainerUpgrade };

export const glasses = {
  lens: '',
  storage: new Map<string, string>(),
  mic: [] as boolean[],
  /** Closing the microphone never answers. */
  closeHangs: false,
  emit: (_ev: unknown): void => {},
};
const bridge = {
  onEvenHubEvent: (f: (ev: unknown) => void) => void (glasses.emit = f),
  createStartUpPageContainer: async () => 0,
  rebuildPageContainer: async () => true,
  textContainerUpgrade: async (u: { content: string }) => ((glasses.lens = u.content), true),
  getLocalStorage: async (k: string) => glasses.storage.get(k) ?? '',
  setLocalStorage: async (k: string, v: string) => (glasses.storage.set(k, v), true),
  audioControl: (on: boolean) => {
    glasses.mic.push(on);
    return !on && glasses.closeHangs ? new Promise<boolean>(() => {}) : Promise.resolve(true);
  },
};
export const waitForEvenAppBridge = async () => bridge;
