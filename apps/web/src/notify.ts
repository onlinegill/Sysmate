import type { Chat, Settings } from "@sysmate/contracts";

function chime() {
  const audio = new AudioContext();
  const tone = audio.createOscillator();
  const gain = audio.createGain();
  gain.gain.value = 0.05;
  tone.connect(gain).connect(audio.destination);
  tone.frequency.value = 660;
  tone.start();
  tone.stop(audio.currentTime + 0.15);
  tone.onended = () => void audio.close();
}

/** Tells the owner when work ends, unless they are already looking at it. */
export function notifyFinished(chat: Chat, settings: Settings | undefined) {
  if (settings?.["sysmate.notifications.enabled"] !== "on" || document.visibilityState === "visible") return;
  const isBot = Boolean(chat.botId || chat.teamId);
  if (settings[isBot ? "sysmate.notifications.bots" : "sysmate.notifications.sessions"] !== "on") return;
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    new Notification("Sysmate finished", { body: chat.title });
  }
  if (settings["sysmate.notifications.sound"] === "on") chime();
}
