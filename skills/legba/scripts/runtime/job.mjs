import { z } from 'zod';

import { JobError } from './errors.mjs';
export { JobError, errorResult } from './errors.mjs';

const selector = z.string().trim().min(1).max(1024);
const step = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('wait'), selector }),
  z.strictObject({ action: z.literal('click'), selector }),
  z.strictObject({ action: z.literal('fill'), selector, value: z.string().max(8192) }),
  z.strictObject({ action: z.literal('press'), selector, key: z.enum(['Enter', 'Tab', 'Escape', 'Space']) }),
]);

export const webURL = z.string().max(8192).refine(value => {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}, 'Expected HTTP(S) URL without embedded credentials.');

export const jobSchema = z.strictObject({
  url: webURL,
  format: z.enum(['html', 'text', 'links']).default('text'),
  steps: z.array(step).max(32).default([]),
  waitFor: selector.optional(),
  waitUntil: z.enum(['domcontentloaded', 'load']).default('load'),
  screenshot: z.boolean().default(false),
  timeoutMs: z.number().int().min(1).max(120_000).default(30_000),
});

export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const reason = issue.code === 'unrecognized_keys' ? 'Unexpected field.' : issue.message;
  throw new JobError('INVALID_INPUT', 'Invalid ' + (issue.path.join('.') || 'job') + '. ' + reason);
}

// Applied to browser traffic as well as the submitted URL. Chromium proxy
// bypass rules check each hop, including redirects beyond Playwright's route.
export function originPolicy(origins) {
  if (origins === undefined) return { check(value) { parse(webURL, value); } };
  const allowed = new Set(parse(z.array(webURL).min(1).max(128), origins).map(value => {
    const url = new URL(value);
    if (url.href !== url.origin + '/' || !/^[a-z0-9.[\]:_-]+$/i.test(url.hostname) ||
        url.hostname.startsWith('.') || url.hostname.includes('..')) {
      throw new JobError('INVALID_ORIGIN', 'Use exact HTTP(S) origins without paths, wildcards or credentials.');
    }
    return url.origin;
  }));
  const rules = [...allowed].map(origin => {
    const url = new URL(origin);
    return url.port ? origin : origin + (url.protocol === 'https:' ? ':443' : ':80');
  });
  return {
    // Only explicitly trusted origins go direct. All other destinations
    // point at an unusable proxy, including the implicit loopback exceptions.
    proxy: { server: 'http://127.0.0.1:0', bypass: ['<-loopback>', ...rules].join(',') },
    check(value) {
      if (!allowed.has(URL.parse(value)?.origin)) {
        throw new JobError('ORIGIN_DENIED', 'URL outside the configured origins.', 403);
      }
    },
  };
}

export function asJobError(error) {
  if (error instanceof JobError) return error;
  if (error?.name === 'TimeoutError') return new JobError('TIMEOUT', 'Job deadline exceeded.', 504);
  if (error?.name === 'AbortError') return new JobError('CANCELLED', 'Job cancelled.', 499);
  if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED/.test(error?.message)) {
    return new JobError('ROUTE_FAILED', 'Destination refused by network policy or proxy.', 502);
  }
  if (/Target .*closed|has been closed|crashed|disconnected/.test(error?.message)) {
    return new JobError('BROWSER_CLOSED', 'Browser or page disconnected.', 503);
  }
  return new JobError('RENDER_FAILED', 'Browser operation failed. Check the destination and selectors.', 502);
}

const maxBytes = 8 * 1024 * 1024;
export async function capture(page, job, check, delayMs = 0) {
  const started = performance.now();
  let response;
  page.on('response', result => {
    if (result.request().isNavigationRequest() && result.frame() === page.mainFrame()) response = result;
  });
  function checkNavigation() {
    check(page.url());
    if (!response?.ok()) {
      throw new JobError('HTTP_STATUS', 'Navigation returned HTTP ' + (response?.status() ?? 'no response') + '.', 502);
    }
  }
  const initial = await page.goto(job.url, { waitUntil: job.waitUntil, timeout: 0 });
  response ??= initial;
  const loaded = performance.now();
  checkNavigation();
  for (const step of job.steps) {
    const target = page.locator(step.selector);
    switch (step.action) {
      case 'wait': await target.waitFor({ state: 'visible' }); break;
      case 'click': await target.click(); break;
      case 'fill': await target.fill(step.value); break;
      case 'press': await target.press(step.key); break;
    }
    checkNavigation();
  }
  if (job.waitFor) await page.locator(job.waitFor).first().waitFor({ state: 'visible' });
  if (delayMs) await page.waitForTimeout(delayMs); // Explicit legacy --wait only.
  const ready = performance.now();
  checkNavigation();
  const data = await page.evaluate(({ format, maxBytes }) => {
    let content;
    if (format === 'html') {
      const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '';
      content = doctype + document.documentElement.outerHTML;
    } else if (format === 'text') {
      content = document.body?.innerText ?? '';
    } else {
      content = [];
      for (const link of document.links) {
        if (!['https:', 'http:'].includes(link.protocol) || link.username || link.password) continue;
        if (content.length === 10000) return null;
        content.push({ text: link.innerText?.trim() ?? '', href: link.href });
      }
    }
    if (content.length > maxBytes) return null;
    return { url: location.href, title: document.title.slice(0, 4096), content };
  }, { format: job.format, maxBytes });
  if (!data || Buffer.byteLength(typeof data.content === 'string' ? data.content : JSON.stringify(data.content)) > maxBytes) {
    throw new JobError('RESULT_LIMIT', 'Capture exceeds 8 MiB or 10,000 links.', 413);
  }
  check(data.url);
  if (job.screenshot) {
    const png = await page.screenshot({ type: 'png', timeout: 0 });
    if (png.length > maxBytes) throw new JobError('RESULT_LIMIT', 'Screenshot exceeds 8 MiB.', 413);
    data.pngBase64 = png.toString('base64');
  }
  return {
    ...data, status: response.status(), format: job.format,
    timing: { navigationMs: loaded - started, actionsMs: ready - loaded, captureMs: performance.now() - ready },
  };
}
