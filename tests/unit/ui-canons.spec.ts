import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CleanupRegistry } from '../../src/app/cleanup';
import type { AppContext } from '../../src/app/context';
import { createTranslator } from '../../src/i18n/translator';
import { defaultSettings } from '../../src/storage/types';
import { attachSettingsHandlers } from '../../src/ui/settings/handlers';
import { type ActiveTab, renderSettingsMenu } from '../../src/ui/settings/modal';
import { injectStyles, removeStyles } from '../../src/ui/styles';
import { pauseAnimationsWhenHidden } from '../../src/utils/window-visibility';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const site = 'hdrezka';

afterEach(() => {
  removeStyles();
  document.body.replaceChildren();
});

describe('UI canons', () => {
  it('keeps middots and inline bullet separators out of source and locales', () => {
    const separators = /\u00b7|\\u00b7|&middot;|&#(?:183|xb7);| (?:\u2022|\\u2022) /i;
    const violations: string[] = [];
    for (const dir of ['src', 'public/_locales']) {
      const entries = readdirSync(join(root, dir), { recursive: true, withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !/\.(?:[cm]?[jt]sx?|css|html|json)$/.test(entry.name)) continue;
        const path = join(entry.parentPath, entry.name);
        readFileSync(path, 'utf8')
          .split('\n')
          .forEach((line, index) => {
            if (separators.test(line)) violations.push(`${relative(root, path)}:${index + 1}`);
          });
      }
    }
    expect(violations).toEqual([]);
  });

  it('renders selected and unselected settings tabs at the same weight', () => {
    injectStyles(site);
    document.body.append(
      renderSettingsMenu({
        settings: defaultSettings('en', site),
        i18n: createTranslator('en'),
        site,
        activeTab: 'general',
        scriptVersion: 'test',
      }),
    );
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    expect(tabs.length).toBeGreaterThan(1);
    expect(tabs.map((tab) => getComputedStyle(tab).fontWeight)).toEqual(tabs.map(() => '600'));

    const radios = Array.from(document.querySelectorAll('[role="radiogroup"] [role="radio"]'));
    expect(radios.length).toBeGreaterThan(1);
    for (const radio of radios) {
      expect(['true', 'false']).toContain(radio.getAttribute('aria-checked'));
      expect(radio.hasAttribute('aria-pressed')).toBe(false);
    }
  });

  it('moves focus and selection through enabled tabs after the menu is replaced', () => {
    const listenerCleanup = new CleanupRegistry();
    const settings = defaultSettings('en', site);
    const i18n = createTranslator('en');
    const ctx = { cleanup: listenerCleanup, i18n } as AppContext;
    let activeTab: ActiveTab = 'general';
    const render = (): HTMLElement => {
      const menu = document.createElement('div');
      menu.append(renderSettingsMenu({ settings, site, i18n, activeTab, scriptVersion: 'test' }));
      document.body.replaceChildren(menu);
      menu.querySelector<HTMLButtonElement>('[data-vs-tab="hotkeys"]')!.disabled = true;
      attachSettingsHandlers(menu, ctx, {
        setActiveTab: (tab) => {
          activeTab = tab;
        },
        rerender: render,
        onDiag: () => undefined,
      });
      return menu;
    };

    try {
      render().querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
      for (const [key, expected] of [
        ['ArrowRight', 'diag'],
        ['Home', 'general'],
        ['ArrowLeft', 'donate'],
        ['ArrowRight', 'general'],
        ['End', 'donate'],
      ]) {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
        for (const tab of tabs) {
          const selected = tab.dataset.vsTab === expected;
          const panel = document.getElementById(tab.getAttribute('aria-controls')!);
          expect(tab.tabIndex).toBe(selected ? 0 : -1);
          expect(tab.getAttribute('aria-selected')).toBe(String(selected));
          expect(panel?.getAttribute('role')).toBe('tabpanel');
          expect(panel?.getAttribute('aria-labelledby')).toBe(tab.id);
          expect(panel?.hidden).toBe(!selected);
          if (selected) expect(document.activeElement).toBe(tab);
        }
      }
    } finally {
      listenerCleanup.dispose();
    }
  });

  it('ref-counts pauseAnimationsWhenHidden, removes listener on last dispose, and keeps dispose idempotent', () => {
    const hadOwn = Object.hasOwn(document, 'hidden');
    const ownDesc = hadOwn ? Object.getOwnPropertyDescriptor(document, 'hidden') : undefined;
    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    try {
      const d1 = pauseAnimationsWhenHidden();
      const d2 = pauseAnimationsWhenHidden();
      expect(document.documentElement.classList.contains('iv-window-hidden')).toBe(true);

      d1();
      d1(); // idempotent double dispose must not drop refcount below 1
      expect(document.documentElement.classList.contains('iv-window-hidden')).toBe(true);

      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(document.documentElement.classList.contains('iv-window-hidden')).toBe(false);

      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(document.documentElement.classList.contains('iv-window-hidden')).toBe(true);

      d2();
      expect(document.documentElement.classList.contains('iv-window-hidden')).toBe(false);

      // Listener must be fully detached after final dispose
      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(document.documentElement.classList.contains('iv-window-hidden')).toBe(false);
    } finally {
      if (hadOwn && ownDesc) Object.defineProperty(document, 'hidden', ownDesc);
      else delete (document as unknown as { hidden?: boolean }).hidden;
      document.documentElement.classList.remove('iv-window-hidden');
    }
  });
});
