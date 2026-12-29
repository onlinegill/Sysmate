type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
export type Dictation = Pick<Recognition, "stop">;

const recognizer = () => {
  const host = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return host.SpeechRecognition ?? host.webkitSpeechRecognition;
};

export const speechInputSupported = () => recognizer() !== undefined;

/** Reports everything heard so far, so a correction replaces what came before it. */
export function startDictation(onText: (text: string) => void, onEnd: () => void): Dictation | undefined {
  const Engine = recognizer();
  if (!Engine) return undefined;
  const engine = new Engine();
  engine.continuous = true;
  engine.interimResults = true;
  engine.lang = navigator.language;
  engine.onresult = (event) => {
    onText(Array.from(event.results, (result) => result[0]?.transcript ?? "").join("").trim());
  };
  engine.onend = onEnd;
  engine.start();
  return engine;
}

export function speak(text: string, voiceName?: string): void {
  if (!("speechSynthesis" in window)) return;
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text.replace(/[*_`#>]/g, ""));
  const voice = speechSynthesis.getVoices().find((item) => item.name === voiceName);
  if (voice) utterance.voice = voice;
  speechSynthesis.speak(utterance);
}
