'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { THEME_STORAGE_KEY } from '../constants';

const THEME_CHANGE_EVENT = 'shadow-trader-theme-change';

function readPreferredDarkMode(): boolean {
  try {
    const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (storedTheme === 'dark') return true;
    if (storedTheme === 'light') return false;
  } catch {
    // Ignore storage access failures in restricted browsing contexts.
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function subscribeTheme(onStoreChange: () => void): () => void {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  window.addEventListener('storage', onStoreChange);
  window.addEventListener(THEME_CHANGE_EVENT, onStoreChange);
  media.addEventListener('change', onStoreChange);
  return () => {
    window.removeEventListener('storage', onStoreChange);
    window.removeEventListener(THEME_CHANGE_EVENT, onStoreChange);
    media.removeEventListener('change', onStoreChange);
  };
}

function subscribeHydrated(): () => void {
  return () => {};
}

export function useTheme() {
  const darkMode = useSyncExternalStore(
    subscribeTheme,
    readPreferredDarkMode,
    () => false
  );
  const themeLoaded = useSyncExternalStore(
    subscribeHydrated,
    () => true,
    () => false
  );

  useEffect(() => {
    if (!themeLoaded) return;
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode, themeLoaded]);

  const setDarkMode = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const current = readPreferredDarkMode();
      const resolved = typeof next === 'function' ? next(current) : next;
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, resolved ? 'dark' : 'light');
      } catch {
        // Ignore storage write errors.
      }
      document.documentElement.classList.toggle('dark', resolved);
      window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
    },
    []
  );

  const toggleDarkMode = useCallback(() => {
    setDarkMode((prev) => !prev);
  }, [setDarkMode]);

  return {
    darkMode,
    themeLoaded,
    toggleDarkMode,
    setDarkMode,
  };
}
