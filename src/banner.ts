/**
 * Animated logo/banner engine for Discovery-Connect.
 *
 * The art is ASCII-safe (it renders even in terminals/fonts that cannot draw
 * Unicode block glyphs, which show up as "???"). Logos were generated with
 * oh-my-logo using the "sunset" palette:
 *
 *   npx oh-my-logo "DC"        sunset --no-color -f Standard
 *   npx oh-my-logo "DISCOVERY" sunset --no-color -f Small
 *   npx oh-my-logo "CONNECT"   sunset --no-color -f Small
 *
 * Set DC_UNICODE=1 to use the original filled block-art DC logo instead.
 */

export type LogoTier = "small" | "large";

/** Small-screen logo: "DC" (Standard ASCII font). */
export const LOGO_DC: string[] = [
  "  ____   ____",
  " |  _ \\ / ___|",
  " | | | | |",
  " | |_| | |___",
  " |____/ \\____|",
];

/** Original oh-my-logo --filled block art (needs a Unicode-capable font). */
export const LOGO_DC_FILLED: string[] = [
  " ██████╗   ██████╗",
  " ██╔══██╗ ██╔════╝",
  " ██║  ██║ ██║",
  " ██║  ██║ ██║",
  " ██████╔╝ ╚██████╗",
  " ╚═════╝   ╚═════╝",
];

/** Large-screen wordmark, part 1. */
export const LOGO_DISCOVERY: string[] = [
  "  ___ ___ ___  ___ _____   _____ _____   __",
  " |   \\_ _/ __|/ __/ _ \\ \\ / / __| _ \\ \\ / /",
  " | |) | |\\__ \\ (_| (_) \\ V /| _||   /\\ V /",
  " |___/___|___/\\___\\___/ \\_/ |___|_|_\\ |_|",
];

/** Large-screen wordmark, part 2. */
export const LOGO_CONNECT: string[] = [
  "   ___ ___  _  _ _  _ ___ ___ _____",
  "  / __/ _ \\| \\| | \\| | __/ __|_   _|",
  " | (_| (_) | .` | .` | _| (__  | |",
  "  \\___\\___/|_|\\_|_|\\_|___\\___| |_|",
];

/** Backwards-compatible alias. */
export const BANNER_ART = LOGO_DC;

export const LOGO_META = {
  tool: "oh-my-logo",
  palette: "sunset",
  colors: ["#ff9966", "#ff5e62", "#ffa34e"],
  fonts: { small: "Standard", large: "Small" },
  filled: "optional via DC_UNICODE=1",
} as const;

export const SUNSET = LOGO_META.colors;

export const BANNER_TITLE = "DISCOVERY CONNECT";
export const BANNER_TAGLINE = "DCTP | LAN + relay chat | DCFTP file transfer";
export const BANNER_CREDIT = "sunset logo | oh-my-logo | inspired by magic-wormhole";

/** ASCII-safe signal meter (renders even without a UTF-8 locale). */
const BARS = "._-=+*#";

export function logoLinesForTier(tier: LogoTier): string[] {
  if (tier === "large") return [...LOGO_DISCOVERY, "", ...LOGO_CONNECT];
  return process.env.DC_UNICODE === "1" ? LOGO_DC_FILLED : LOGO_DC;
}

export function pickLogoTier(width: number, height = 24): LogoTier {
  return width >= 80 && height >= 20 ? "large" : "small";
}

export function logoWidth(tier: LogoTier): number {
  return Math.max(...logoLinesForTier(tier).map((l) => l.length));
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function mix(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function toHex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** Sample a multi-stop gradient at position t in [0,1]. */
export function sampleGradient(stops: readonly string[], t: number): string {
  if (stops.length === 0) return "#ffffff";
  if (stops.length === 1) return stops[0];
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  return toHex(mix(hexToRgb(stops[idx]), hexToRgb(stops[idx + 1]), scaled - idx));
}

export class BannerEngine {
  private tick = 0;

  constructor(private tier: LogoTier = "small", private stops: readonly string[] = SUNSET) {}

  setTier(tier: LogoTier): void {
    this.tier = tier;
  }

  get tierName(): LogoTier {
    return this.tier;
  }

  get frame(): number {
    return this.tick;
  }

  step(): void {
    this.tick = (this.tick + 1) % 1024;
  }

  /** blessed-tagged frame with a travelling sunset gradient + signal meter. */
  frameTags(): string {
    const lines = logoLinesForTier(this.tier);
    const n = lines.length;
    return lines
      .map((row, i) => {
        if (!row.trim()) return "";
        const pos = (i / Math.max(1, n - 1) + this.tick * 0.09) % 1;
        const color = sampleGradient(this.stops, pos);
        const meter =
          i === 1 ? `  {${color}-fg}${BARS[(this.tick + i) % BARS.length].repeat(3)}{/}` : "";
        return `{#${color.slice(1)}-fg}${row}{/}${meter}`;
      })
      .join("\n");
  }

  /** Raw ANSI truecolor frame for plain terminals. */
  frameAnsi(): string {
    const lines = logoLinesForTier(this.tier);
    const n = lines.length;
    return lines
      .map((row, i) => {
        if (!row.trim()) return "";
        const pos = (i / Math.max(1, n - 1) + this.tick * 0.09) % 1;
        const [r, g, b] = hexToRgb(sampleGradient(this.stops, pos));
        const meter = i === 1 ? `  ${BARS[(this.tick + i) % BARS.length].repeat(3)}` : "";
        return `\x1b[38;2;${r};${g};${b}m${row}\x1b[0m${meter}`;
      })
      .join("\n");
  }
}

/** Static blessed-tagged logo, for welcome screens. */
export function bannerStaticTags(tier: LogoTier = "small"): string {
  const lines = logoLinesForTier(tier);
  const n = lines.length;
  return lines
    .map((row, i) => {
      if (!row.trim()) return "";
      const color = sampleGradient(SUNSET, i / Math.max(1, n - 1));
      return `{#${color.slice(1)}-fg}${row}{/}`;
    })
    .join("\n");
}

/** Static ANSI logo. */
export function bannerStaticAnsi(tier: LogoTier = "small"): string {
  const lines = logoLinesForTier(tier);
  const n = lines.length;
  return lines
    .map((row, i) => {
      if (!row.trim()) return "";
      const [r, g, b] = hexToRgb(sampleGradient(SUNSET, i / Math.max(1, n - 1)));
      return `\x1b[38;2;${r};${g};${b}m${row}\x1b[0m`;
    })
    .join("\n");
}

export function logoPlain(tier: LogoTier = "small"): string {
  return logoLinesForTier(tier).join("\n");
}

export function creditLine(): string {
  return `${BANNER_TITLE}\n${BANNER_TAGLINE}\n${BANNER_CREDIT}`;
}
