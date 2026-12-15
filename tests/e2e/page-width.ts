// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, type Page } from '@playwright/test';

/** Asserts the page is exactly viewport-wide; on failure the message names the widest overflowing elements. */
export async function expectNoPageOverflow(page: Page, width: number) {
  const report = await page.evaluate((viewport) => {
    const scrollWidth = document.documentElement.scrollWidth;
    const describe = (el: Element) => {
      const id = el.id ? `#${el.id}` : '';
      const classes = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
      return `${el.tagName.toLowerCase()}${id}${classes}`;
    };
    const wide = [...document.querySelectorAll('body *')].map((el) => ({ el, right: el.getBoundingClientRect().right }))
      .filter(({ right }) => right > viewport + 0.5).sort((a, b) => b.right - a.right).slice(0, 5)
      .map(({ el, right }) => `${describe(el)} right=${Math.round(right)} text="${(el.textContent ?? '').trim().slice(0, 40)}"`);
    return { scrollWidth, wide };
  }, width);
  expect(report.scrollWidth, `page is ${report.scrollWidth}px wide at ${width}px; widest elements:\n${report.wide.join('\n')}`).toBe(width);
}
