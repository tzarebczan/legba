import { createRequire } from 'node:module';
import { JobError } from './job.mjs';

export const contextOptions = {
  viewport: { width: 1366, height: 768 }, locale: 'en-US',
  serviceWorkers: 'block', acceptDownloads: false,
};

export function chromiumEngine() {
  try {
    return createRequire(process.env.LEGBA_PLAYWRIGHT_BASE || import.meta.url)('playwright').chromium;
  } catch {
    throw new JobError('BROWSER_UNAVAILABLE', 'Install dependencies and run npm run browser:install.', 503);
  }
}

export function launchOptions(proxy) {
  return {
    headless: true, chromiumSandbox: true, timeout: 20_000, proxy,
    ...(process.env.LEGBA_CHROMIUM_PATH ? { executablePath: process.env.LEGBA_CHROMIUM_PATH } : {}),
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
  };
}

export function launchError(error) {
  const detail = error?.message ?? '';
  let message = 'Could not start sandboxed Chromium. Check the browser installation and sandbox support.';
  if (/No usable sandbox|sandboxing failed|Failed to move to new namespace/i.test(detail)) {
    message = 'Chromium cannot use its sandbox here. Run as a non-root user on a host with sandbox support.';
  } else if (/executable doesn.t exist/i.test(detail)) {
    message = 'Chromium is missing. Run npm run browser:install with the account that will run the browser.';
  } else if (/missing dependencies|error while loading shared libraries/i.test(detail)) {
    message = 'Missing Chromium system libraries. Check the Playwright system requirements for this host.';
  }
  return new JobError('BROWSER_UNAVAILABLE', message, 503);
}

export async function preparePage(context) {
  context.setDefaultTimeout(0); // The scheduler owns the end-to-end deadline.
  const page = context.pages()[0] ?? await context.newPage();
  context.on('page', other => {
    if (other !== page) void other.close().catch(() => {});
  });
  return { context, page };
}

// Only blank, never-used contexts enter the reserve. A job consumes its slot
// once, and destroys it even on failure. No storage state is imported.
export class BrowserPool {
  #browser;
  #launching;
  #reserve = [];
  #closed = false;
  #replenishing = new Set();

  constructor({ warm, proxy, chromium = chromiumEngine() }) {
    this.warm = warm;
    this.options = launchOptions(proxy);
    this.chromium = chromium;
    this.launches = 0;
  }

  get ready() { return this.#reserve.filter(slot => slot.ready).length; }
  get connected() { return this.#browser?.isConnected() ?? false; }

  async verifyReady() {
    const slot = this.#reserve.find(item => item.ready);
    if (!slot || !this.connected) return false;
    const { page } = await slot.task;
    return page.url() === 'about:blank' && (await page.title()) === '';
  }

  async #getBrowser() {
    if (this.#closed) throw new JobError('CLOSED', 'Runtime is closing.', 503);
    if (this.connected) return this.#browser;
    if (!this.#launching) {
      this.#launching = this.chromium.launch(this.options).then(browser => {
        this.launches++;
        this.#browser = browser;
        browser.once('disconnected', () => {
          if (this.#browser === browser) {
            this.#browser = undefined;
            this.#reserve.length = 0;
          }
        });
        return browser;
      }, error => {
        throw launchError(error);
      }).finally(() => { this.#launching = undefined; });
    }
    return this.#launching;
  }

  async #blank() {
    const browser = await this.#getBrowser();
    const context = await browser.newContext(contextOptions);
    try {
      return await preparePage(context);
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  }

  #refill() {
    while (!this.#closed && this.#reserve.length < this.warm) {
      const slot = { ready: false };
      this.#reserve.push(slot);
      slot.task = this.#blank().then(blank => {
        slot.ready = true;
        return blank;
      });
      this.#replenishing.add(slot.task);
      slot.task.then(
        () => this.#replenishing.delete(slot.task),
        () => {
          this.#replenishing.delete(slot.task);
          const index = this.#reserve.indexOf(slot);
          if (index >= 0) this.#reserve.splice(index, 1);
        },
      );
    }
  }

  async start() {
    await this.#getBrowser();
    this.#refill();
    await Promise.all(this.#reserve.map(slot => slot.task));
  }

  take(refill = true) {
    const slot = this.#reserve.shift();
    const next = slot?.task ?? this.#blank();
    if (refill) this.#refill();
    return next;
  }

  async close() {
    this.#closed = true;
    this.#reserve.length = 0;
    await this.#launching?.catch(() => {});
    await this.#browser?.close();
    await Promise.allSettled(this.#replenishing);
  }
}
