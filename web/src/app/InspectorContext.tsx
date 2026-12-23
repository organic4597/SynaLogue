import { createPortal } from 'react-dom';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

interface InspectorState {
  title: string;
  content: ReactNode;
}

interface WorkspaceShellContextValue {
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;
  inspector: InspectorState | null;
  openInspector: (title: string, content: ReactNode) => void;
  closeInspector: () => void;
  traySlot: HTMLElement | null;
  setTraySlot: (el: HTMLElement | null) => void;
  closeMobileDrawer: () => void;
  registerMobileDrawerCloser: (fn: () => void) => void;
}

const Ctx = createContext<WorkspaceShellContextValue>({
  sidebarCollapsed: false,
  setSidebarCollapsed: () => {},
  toggleSidebar: () => {},
  inspector: null,
  openInspector: () => {},
  closeInspector: () => {},
  traySlot: null,
  setTraySlot: () => {},
  closeMobileDrawer: () => {},
  registerMobileDrawerCloser: () => {},
});

export function InspectorProvider({ children }: { children: ReactNode }) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [inspector, setInspector] = useState<InspectorState | null>(null);
  const [traySlot, setTraySlot] = useState<HTMLElement | null>(null);
  const [drawerCloser, setDrawerCloser] = useState<() => void>(() => () => {});

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((v) => !v);
  }, []);

  const openInspector = useCallback((title: string, content: ReactNode) => {
    setInspector({ title, content });
  }, []);

  const closeInspector = useCallback(() => {
    setInspector(null);
  }, []);

  const registerMobileDrawerCloser = useCallback((fn: () => void) => {
    setDrawerCloser(() => fn);
  }, []);

  useEffect(() => {
    if (!inspector) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setInspector(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inspector]);

  const value = useMemo(
    () => ({
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      inspector,
      openInspector,
      closeInspector,
      traySlot,
      setTraySlot,
      closeMobileDrawer: drawerCloser,
      registerMobileDrawerCloser,
    }),
    [
      sidebarCollapsed,
      toggleSidebar,
      inspector,
      openInspector,
      closeInspector,
      traySlot,
      drawerCloser,
      registerMobileDrawerCloser,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWorkspaceShell() {
  return useContext(Ctx);
}

export function ContextTray({
  children,
  inlineWhenNoTray = false,
}: {
  children: ReactNode;
  inlineWhenNoTray?: boolean;
}) {
  const { traySlot } = useWorkspaceShell();
  if (traySlot) return createPortal(children, traySlot);
  return inlineWhenNoTray ? <>{children}</> : null;
}
