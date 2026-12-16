// Every glyph in the admin comes from lucide-static (operator mandate).
import log from "lucide-static/icons/scroll-text.svg?raw";
import radio from "lucide-static/icons/radio.svg?raw";
import tune from "lucide-static/icons/sliders-horizontal.svg?raw";
import library from "lucide-static/icons/library.svg?raw";
import system from "lucide-static/icons/cpu.svg?raw";
import play from "lucide-static/icons/play.svg?raw";
import stop from "lucide-static/icons/square.svg?raw";
import skip from "lucide-static/icons/skip-forward.svg?raw";
import weather from "lucide-static/icons/cloud-lightning.svg?raw";
import cb from "lucide-static/icons/radio-receiver.svg?raw";
import hf from "lucide-static/icons/globe.svg?raw";
import pause from "lucide-static/icons/timer.svg?raw";
import lockout from "lucide-static/icons/ban.svg?raw";
import volume from "lucide-static/icons/volume-2.svg?raw";
import volumeOff from "lucide-static/icons/volume-x.svg?raw";
import close from "lucide-static/icons/x.svg?raw";
import external from "lucide-static/icons/arrow-up-right.svg?raw";
import chevron from "lucide-static/icons/chevron-right.svg?raw";
import trash from "lucide-static/icons/trash-2.svg?raw";
import plus from "lucide-static/icons/plus.svg?raw";
import check from "lucide-static/icons/check.svg?raw";
import power from "lucide-static/icons/power.svg?raw";
import refresh from "lucide-static/icons/refresh-cw.svg?raw";
import bell from "lucide-static/icons/bell-ring.svg?raw";
import map from "lucide-static/icons/map.svg?raw";
import home from "lucide-static/icons/house.svg?raw";
// speaker reuses volume-2; speakerOff reuses volume-x
const ICONS = { log, radio, tune, library, system, play, stop, skip, weather, cb, hf, pause, lockout, volume, volumeOff, close, external, chevron, trash, plus, check, power, refresh, bell, map, home, speaker: volume, speakerOff: volumeOff } as const;
export type IconName = keyof typeof ICONS;

export function ico(name: IconName, cls = "kc-ico"): string {
  return ICONS[name].replace("<svg", `<svg class="${cls}" aria-hidden="true" focusable="false"`);
}
