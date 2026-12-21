import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { Theme } from "@astryxdesign/core/theme";
import { defaultThemeSlug, themes } from "../astryx-themes";

export type ColorMode = "light" | "dark";
export type ThemePreference = "light" | "dark" | "system";

interface ThemeContextValue {
  mode: ColorMode;
  preference: ThemePreference;
  toggleMode: () => void;
  setMode: (mode: ColorMode) => void;
  setPreference: (pref: ThemePreference) => void;
}

const STORAGE_KEY = "synalogue:theme-mode";
const ThemeCtx = createContext<ThemeContextValue>({
  mode: "light",
  preference: "light",
  toggleMode: () => {},
  setMode: () => {},
  setPreference: () => {},
});

function initialPreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "dark" || saved === "light" || saved === "system") return saved;
  } catch {
    // ignore storage errors
  }
  return "light";
}

function resolveMode(pref: ThemePreference): ColorMode {
  if (pref === "dark" || pref === "light") return pref;
  if (typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPrefState] = useState<ThemePreference>(initialPreference);
  const [mode, setResolvedMode] = useState<ColorMode>(() => resolveMode(initialPreference()));

  const setPreference = (next: ThemePreference) => {
    setPrefState(next);
    setResolvedMode(resolveMode(next));
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  useEffect(() => {
    setResolvedMode(resolveMode(preference));
    if (preference !== "system" || typeof window === "undefined") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setResolvedMode(mq.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [preference]);

  useEffect(() => {
    document.documentElement.dataset.theme = mode;
  }, [mode]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      mode,
      preference,
      setPreference,
      setMode: (m: ColorMode) => setPreference(m),
      toggleMode: () => setPreference(mode === "dark" ? "light" : "dark"),
    }),
    [mode, preference],
  );

  return (
    <ThemeCtx.Provider value={value}>
      <Theme theme={themes[defaultThemeSlug]} mode={mode}>
        {children}
      </Theme>
    </ThemeCtx.Provider>
  );
}

export function useColorMode() {
  return useContext(ThemeCtx);
}
