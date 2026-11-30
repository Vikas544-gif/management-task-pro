import { createContext, useContext, useState, useLayoutEffect, ReactNode } from "react";

export type ThemeName =
  | "light"
  | "dark"
  | "sepia"
  | "ocean"
  | "sunset"
  | "neon"
  | "bubblegum"
  | "cyberpunk"
  | "gold"
  | "mango"
  | "mint"
  | "boardroom"
  | "confetti"
  | "rosewood"
  | "duo"
  | "inf-sunset"
  | "inf-gold"
  | "inf-rose"
  | "inf-light"
  | "inf-pastel"
  | "inf-candy"
  | "inf-tropical"
  | "inf-peacock";
export type Accent =
  | "indigo"
  | "blue"
  | "emerald"
  | "violet"
  | "rose"
  | "amber"
  | "teal"
  | "cyan"
  | "pink"
  | "orange"
  | "lime"
  | "fuchsia"
  | "sky";

export const THEMES: { id: ThemeName; label: string; emoji: string; bg: string; fg: string }[] = [
  { id: "light", label: "Light", emoji: "☀️", bg: "hsl(210 40% 98%)", fg: "hsl(222 47% 11%)" },
  { id: "dark", label: "Dark", emoji: "🌑", bg: "hsl(222 47% 9%)", fg: "hsl(210 40% 98%)" },
  { id: "sepia", label: "Sepia", emoji: "📜", bg: "hsl(40 38% 95%)", fg: "hsl(30 28% 16%)" },
  { id: "ocean", label: "Ocean", emoji: "🌊", bg: "hsl(200 60% 8%)", fg: "hsl(190 30% 92%)" },
  { id: "sunset", label: "Sunset", emoji: "🌇", bg: "hsl(280 35% 10%)", fg: "hsl(30 40% 94%)" },
  { id: "neon", label: "Neon", emoji: "⚡", bg: "hsl(250 50% 6%)", fg: "hsl(180 60% 88%)" },
  { id: "bubblegum", label: "Bubblegum", emoji: "🍬", bg: "hsl(330 60% 97%)", fg: "hsl(320 40% 18%)" },
  { id: "cyberpunk", label: "Cyberpunk", emoji: "🌆", bg: "hsl(268 55% 7%)", fg: "hsl(325 100% 62%)" },
  { id: "gold", label: "Royal Gold", emoji: "👑", bg: "hsl(40 12% 8%)", fg: "hsl(43 90% 58%)" },
  { id: "mango", label: "Mango", emoji: "🥭", bg: "hsl(30 80% 97%)", fg: "hsl(18 90% 48%)" },
  { id: "mint", label: "Mint", emoji: "🌿", bg: "hsl(160 40% 96%)", fg: "hsl(168 84% 28%)" },
  { id: "boardroom", label: "Boardroom", emoji: "💼", bg: "hsl(214 30% 96%)", fg: "hsl(217 85% 42%)" },
  { id: "confetti", label: "Confetti", emoji: "🎉", bg: "hsl(270 70% 97%)", fg: "hsl(268 85% 55%)" },
  { id: "duo", label: "Dusk & Dawn", emoji: "🌗", bg: "hsl(220 33% 97%)", fg: "hsl(250 62% 24%)" },
  { id: "rosewood", label: "Rosewood", emoji: "🌹", bg: "hsl(36 40% 96%)", fg: "hsl(345 52% 38%)" },
  { id: "inf-sunset", label: "Infinity Sunset", emoji: "🌇", bg: "#1a0808", fg: "#ff7a18" },
  { id: "inf-gold", label: "Infinity Royal Gold", emoji: "👑", bg: "#080a18", fg: "#f5c542" },
  { id: "inf-rose", label: "Rose Pink", emoji: "🌸", bg: "#1c0814", fg: "#ff6ec7" },
  { id: "inf-light", label: "Infinity Light", emoji: "☀️", bg: "#f3f5fa", fg: "#172033" },
  { id: "inf-pastel", label: "Light Pastel", emoji: "🎀", bg: "#fff1f2", fg: "#2a2240" },
  { id: "inf-candy", label: "Candy Pop", emoji: "🍭", bg: "#ffe0f0", fg: "#2b1646" },
  { id: "inf-tropical", label: "Tropical", emoji: "🌴", bg: "#d9fff0", fg: "#0f3b2e" },
  { id: "inf-peacock", label: "Peacock", emoji: "🦚", bg: "#021a1f", fg: "#00d4c8" },
];

export const ACCENTS: { id: Accent; label: string; swatch: string }[] = [
  { id: "indigo", label: "Indigo", swatch: "hsl(239 84% 67%)" },
  { id: "blue", label: "Blue", swatch: "hsl(217 91% 60%)" },
  { id: "sky", label: "Sky", swatch: "hsl(199 89% 48%)" },
  { id: "cyan", label: "Cyan", swatch: "hsl(188 86% 43%)" },
  { id: "teal", label: "Teal", swatch: "hsl(175 84% 32%)" },
  { id: "emerald", label: "Emerald", swatch: "hsl(160 84% 39%)" },
  { id: "lime", label: "Lime", swatch: "hsl(84 70% 40%)" },
  { id: "amber", label: "Amber", swatch: "hsl(32 95% 44%)" },
  { id: "orange", label: "Orange", swatch: "hsl(25 95% 53%)" },
  { id: "rose", label: "Rose", swatch: "hsl(347 77% 50%)" },
  { id: "pink", label: "Pink", swatch: "hsl(330 81% 60%)" },
  { id: "fuchsia", label: "Fuchsia", swatch: "hsl(292 84% 61%)" },
  { id: "violet", label: "Violet", swatch: "hsl(262 83% 58%)" },
];

const DARK_THEMES: ThemeName[] = ["dark", "ocean", "sunset", "neon", "cyberpunk", "gold", "inf-sunset", "inf-gold", "inf-rose", "inf-peacock"];

interface ThemeState {
  theme: ThemeName;
  accent: Accent;
  setTheme: (t: ThemeName) => void;
  setAccent: (a: Accent) => void;
}

const ThemeContext = createContext<ThemeState | undefined>(undefined);

const STORAGE_KEY = "iss_theme";

function loadInitial(): { theme: ThemeName; accent: Accent } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // migrate older { mode: "light" | "dark" } shape
      const themeCandidate: string = parsed.theme ?? parsed.mode ?? "light";
      const theme = THEMES.some((t) => t.id === themeCandidate) ? (themeCandidate as ThemeName) : "light";
      const accent = ACCENTS.some((a) => a.id === parsed.accent) ? (parsed.accent as Accent) : "indigo";
      return { theme, accent };
    }
  } catch {
    /* ignore */
  }
  return { theme: "light", accent: "indigo" };
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const initial = loadInitial();
  const [theme, setThemeState] = useState<ThemeName>(initial.theme);
  const [accent, setAccentState] = useState<Accent>(initial.accent);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.setAttribute("data-accent", accent);
    root.classList.toggle("dark", DARK_THEMES.includes(theme));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ theme, accent }));
    } catch {
      /* ignore */
    }
  }, [theme, accent]);

  const value: ThemeState = {
    theme,
    accent,
    setTheme: setThemeState,
    setAccent: setAccentState,
  };

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used within a ThemeProvider");
  return ctx;
}
