import type { IPublicSettingVo } from '@teable/openapi';
import { axios, BaseNodeResourceType, GET_PUBLIC_SETTING } from '@teable/openapi';
import { GRID_CONTAINER_ATTR } from '@teable/sdk/components/grid/configs';
import { useCellAttachmentUploadStore } from '@teable/sdk/store/use-attachment-upload-store';
import ms from 'ms';
import { useRouter } from 'next/router';
import { useEffect } from 'react';
import type { IServerEnv } from '@/lib/server-env';
import { parseBaseSlug } from './useBaseResource';
import { useEmbedMode } from './useEmbedMode';

export const STALE_TAB_CHECK_INTERVAL = ms('30m');
export const STALE_TAB_MIN_AGE = ms('24h');
export const STALE_TAB_MIN_IDLE = ms('2h');
export const STALE_TAB_RELOADED_FOR_KEY = 'teable:stale-tab-reloaded-for';

const GRID_SELECTOR = `[${GRID_CONTAINER_ATTR}]`;

/**
 * Open layers, and the places outside of one that hold input until it is submitted (a new record,
 * a comment, a plugin). A place like that says so itself with `data-keep-tab-open`, also while it
 * is out of sight.
 */
const HOLDS_INPUT_SELECTOR = [
  '[role="dialog"]:not([data-state="closed"])',
  '[role="alertdialog"]:not([data-state="closed"])',
  '[data-keep-tab-open]',
].join(',');

const EDITOR_SELECTOR = [
  'input:not([type="checkbox"], [type="radio"], [type="file"], [type="hidden"])',
  'textarea',
  '[contenteditable="true"]',
].join(',');

const ACTIVITY_EVENTS = [
  'pointerdown',
  'pointermove',
  'touchstart',
  'wheel',
  'keydown',
  'input',
] as const;

/** The version of the code that is running, written into the document when it was loaded. */
const getLoadedVersion = () =>
  // eslint-disable-next-line @typescript-eslint/naming-convention
  (window as { __TE__?: IServerEnv }).__TE__?.buildVersion;

/** The version the server runs now. Naming ours in the request shows who is on an old one. */
const fetchServedVersion = async (loadedVersion: string) => {
  try {
    const { data } = await axios.get<IPublicSettingVo>(GET_PUBLIC_SETTING, {
      params: { clientVersion: loadedVersion },
    });
    return data.buildVersion;
  } catch {
    return undefined;
  }
};

const isOutOfSight = (element: Element) => {
  // Inherited, and a child can be shown again, so only the element's own value counts.
  if (getComputedStyle(element).visibility === 'hidden') return true;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const { display, opacity } = getComputedStyle(node);
    if (display === 'none' || opacity === '0') return true;
  }
  return false;
};

/**
 * Text typed somewhere that is not saved: a cell being edited, a message to the chat, a search.
 *
 * Only what is in sight counts. The grid keeps an editor with the value of the selected cell,
 * transparent until the cell is edited, and a closed chat or a tab in the background stays mounted
 * with text that is saved.
 */
const holdsTypedText = () => {
  const focused = document.activeElement;
  // What happens inside a frame is out of sight.
  if (focused instanceof HTMLIFrameElement) return true;
  return [...document.querySelectorAll(EDITOR_SELECTOR)].some((editor) => {
    if (isOutOfSight(editor)) return false;
    // A cell being emptied is an edit too.
    if (editor === focused && editor.closest(GRID_SELECTOR)) return true;
    const isField = editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement;
    return Boolean(isField ? editor.value : editor.textContent);
  });
};

/** A grid is on screen, what was entered on the page is saved, and nothing is on its way. */
const canReload = () =>
  [...document.querySelectorAll(GRID_SELECTOR)].some((grid) => grid.getClientRects().length > 0) &&
  !document.querySelector(HOLDS_INPUT_SELECTOR) &&
  !holdsTypedText() &&
  !useCellAttachmentUploadStore.getState().hasActiveUploads();

/**
 * One reload per version served, so a page that comes back old (from a server not yet replaced)
 * is not reloaded again and again. Without storage to remember it in, there is no reload.
 */
const claimReload = (servedVersion: string) => {
  try {
    if (sessionStorage.getItem(STALE_TAB_RELOADED_FOR_KEY) === servedVersion) return false;
    sessionStorage.setItem(STALE_TAB_RELOADED_FOR_KEY, servedVersion);
    return sessionStorage.getItem(STALE_TAB_RELOADED_FOR_KEY) === servedVersion;
  } catch {
    return false;
  }
};

/**
 * Brings a grid page that has been open for days up to the version the server runs, by reloading
 * it while nobody is using it.
 *
 * Moving between pages already does this: Next.js loads the page anew when the build changed. But
 * switching tables in a project is a shallow route change, which asks the server for no page, so a
 * tab that stays in one project keeps its old code, and its fixed bugs, for as long as it is open.
 *
 * Only a grid is reloaded, as what is entered in its cells is saved right away. The address and the
 * view stay; the scroll position, the selection and the undo history go, hence the long idle time.
 */
export const useReloadStaleTab = () => {
  const embedMode = useEmbedMode();
  const { pathname, query } = useRouter();
  const onTable =
    pathname === '/base/[baseId]/[[...slug]]' &&
    parseBaseSlug(query.slug as string[] | undefined).resourceType === BaseNodeResourceType.Table;
  // The native app decides itself when its WebView loads.
  const enabled = onTable && !embedMode;

  useEffect(() => {
    if (!enabled) return;

    let lastActivityAt = Date.now();
    let lastServedVersion: string | undefined;
    let left = false;
    const onActivity = () => {
      lastActivityAt = Date.now();
    };

    const check = async () => {
      const loadedVersion = getLoadedVersion();
      if (!loadedVersion || Date.now() - performance.timeOrigin < STALE_TAB_MIN_AGE) return;

      const servedVersion = await fetchServedVersion(loadedVersion);
      // The grid was left meanwhile: what is done on the page since is not seen from here.
      if (left) return;
      // Two checks in a row have to agree: while a release rolls out, old and new servers both answer.
      const settled = servedVersion === lastServedVersion;
      lastServedVersion = servedVersion;
      if (!servedVersion || !settled || servedVersion === loadedVersion) return;

      const idle = Date.now() - lastActivityAt >= STALE_TAB_MIN_IDLE;
      if (!idle || !canReload() || !claimReload(servedVersion)) return;
      window.location.reload();
    };

    const options = { capture: true, passive: true };
    ACTIVITY_EVENTS.forEach((event) => window.addEventListener(event, onActivity, options));
    // Not captured: only the window itself coming back counts, not focus moving inside the page.
    window.addEventListener('focus', onActivity);
    const timer = setInterval(() => void check(), STALE_TAB_CHECK_INTERVAL);
    return () => {
      left = true;
      ACTIVITY_EVENTS.forEach((event) => window.removeEventListener(event, onActivity, options));
      window.removeEventListener('focus', onActivity);
      clearInterval(timer);
    };
  }, [enabled]);
};
