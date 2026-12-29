import circuit from "./bot-icons/circuit.svg?raw";
import forge from "./bot-icons/forge.svg?raw";
import itSupport from "./bot-icons/it-support.svg?raw";
import newsEditor from "./bot-icons/news-editor.svg?raw";
import nova from "./bot-icons/nova.svg?raw";
import orbit from "./bot-icons/orbit.svg?raw";
import pulse from "./bot-icons/pulse.svg?raw";

export const BOT_COLORS: Record<string, string> = {
  violet: "#695cfa", blue: "#406bf0", teal: "#147d87", green: "#1f9d55", amber: "#b7791f", orange: "#dd6b20",
  red: "#d64545", pink: "#ce4e8a", cyan: "#0e8fb3", indigo: "#4f46c8", slate: "#55606e",
};

/** The drawings keep their own second color. Their shared class names are styled in system.css. */
const clean = (svg: string) => svg.replace(/<title>[\s\S]*?<\/title>|<style>[\s\S]*?<\/style>/g, "").replace(/^<svg[^>]*>/, (tag) => tag.replace(/ (width|height)="\d+"/g, ""));
const FACES: Record<string, { svg: string; accent: string; label: string }> = {
  nova: { svg: clean(nova), accent: "#31cfc0", label: "Nova" },
  orbit: { svg: clean(orbit), accent: "#f36dad", label: "Orbit" },
  forge: { svg: clean(forge), accent: "#b6ea53", label: "Forge" },
  pulse: { svg: clean(pulse), accent: "#55d2c5", label: "Pulse" },
  circuit: { svg: clean(circuit), accent: "#f5a93b", label: "Circuit" },
  "it-support": { svg: clean(itSupport), accent: "#10b5a5", label: "IT Support" },
  "news-editor": { svg: clean(newsEditor), accent: "#08bfa9", label: "News Editor" },
};
export const BOT_FACES = Object.keys(FACES);

export function BotFace({ icon, color, size = 28 }: { icon?: string; color?: string; size?: number }) {
  const face = FACES[icon ?? ""] ?? (FACES.nova as (typeof FACES)[string]);
  const style = { "--bot-primary": BOT_COLORS[color ?? ""] ?? BOT_COLORS.violet, "--bot-accent": face.accent, width: `${size}px`, height: `${size}px` };
  return <span class="bot-face" aria-hidden="true" style={style} dangerouslySetInnerHTML={{ __html: face.svg }} />;
}

export const faceLabel = (icon: string) => FACES[icon]?.label ?? icon;
