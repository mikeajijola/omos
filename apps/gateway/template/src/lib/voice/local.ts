export type LocalRecognition = {
  processLocally?: boolean;
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult:
    | ((event: {
        results: ArrayLike<ArrayLike<{ transcript: string }>>;
      }) => void)
    | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};
export type LocalRecognitionConstructor = {
  new (): LocalRecognition;
  available?: (options: {
    langs: string[];
    processLocally: true;
  }) => Promise<string>;
};
export type VoiceBrowser = {
  SpeechRecognition?: LocalRecognitionConstructor;
  webkitSpeechRecognition?: LocalRecognitionConstructor;
};
export const LOCAL_INPUT_UNAVAILABLE =
  "On-device voice input is unavailable in this browser or its local language pack is missing. Type your request; cloud recognition is disabled.";

/** Checks installed local packs only; never downloads a pack or starts a microphone. */
export async function prepareLocalRecognition(
  browser: VoiceBrowser,
  lang = "en-GB",
) {
  const Constructor =
    browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  if (!Constructor || typeof Constructor.available !== "function")
    throw new Error(LOCAL_INPUT_UNAVAILABLE);
  const recognition = new Constructor();
  // Assigning a made-up property on an older remote-only implementation would
  // silently do nothing, so support must exist before setting this constraint.
  if (!("processLocally" in recognition))
    throw new Error(LOCAL_INPUT_UNAVAILABLE);
  recognition.processLocally = true;
  if (recognition.processLocally !== true)
    throw new Error(LOCAL_INPUT_UNAVAILABLE);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await Promise.race([
      Constructor.available({ langs: [lang], processLocally: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(LOCAL_INPUT_UNAVAILABLE)),
          5000,
        );
      }),
    ]);
    if (status !== "available") throw new Error(LOCAL_INPUT_UNAVAILABLE);
  } catch {
    throw new Error(LOCAL_INPUT_UNAVAILABLE);
  } finally {
    if (timer) clearTimeout(timer);
  }
  recognition.lang = lang;
  recognition.continuous = false;
  recognition.interimResults = false;
  return recognition;
}

/** Never allow the browser to choose its default (potentially remote) voice. */
export function speakOnDevice(
  synthesis: Pick<SpeechSynthesis, "getVoices" | "speak">,
  Utterance: new (text: string) => SpeechSynthesisUtterance,
  text: string,
  handlers: { end: () => void; error: () => void },
  lang = "en-GB",
) {
  const local = synthesis
    .getVoices()
    .filter((voice) => voice.localService === true);
  const voice =
    local.find((voice) => voice.lang.toLowerCase() === lang.toLowerCase()) ??
    local.find((voice) => voice.lang.split("-")[0] === lang.split("-")[0]) ??
    local[0];
  if (!voice)
    throw new Error(
      "No on-device playback voice is available yet. Enable a local voice on your device, then retry. Cloud speech playback is disabled.",
    );
  const utterance = new Utterance(text);
  utterance.voice = voice;
  utterance.lang = voice.lang;
  utterance.onend = handlers.end;
  utterance.onerror = handlers.error;
  synthesis.speak(utterance);
  return utterance;
}
