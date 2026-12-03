import AxeBuilder from "@axe-core/playwright";
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

export interface ErrorGuard {
  assertNoErrors(): void;
}

export function attachConsoleErrorGuard(page: Page): ErrorGuard {
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(`pageerror: ${error.message}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(`console.error: ${message.text()}`);
    }
  });
  return {
    assertNoErrors(): void {
      expect(errors, "Unexpected browser errors").toEqual([]);
    },
  };
}

export async function assertZeroHorizontalOverflow(page: Page, context: string): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `Horizontal page overflow (${context})`).toBeLessThanOrEqual(0);
}

export async function assertZeroTableClipping(
  page: Page,
  context: string,
  options: { readonly desktop: boolean },
): Promise<void> {
  const issues = await page.evaluate((desktop) => {
    const problems: string[] = [];
    for (const scroller of document.querySelectorAll<HTMLElement>(".ops-scroll")) {
      if (scroller.offsetParent === null) continue;
      const hasJobsTable = scroller.querySelector('[class*="ops-jobs-table"]') !== null;
      if (!desktop && !hasJobsTable) continue;
      if (scroller.scrollWidth > scroller.clientWidth + 1) {
        problems.push(
          `.ops-scroll overflows by ${String(scroller.scrollWidth - scroller.clientWidth)}px`,
        );
      }
    }
    if (desktop) {
      for (const td of document.querySelectorAll<HTMLElement>('td[data-col="links"]')) {
        if (td.offsetParent === null) continue;
        const tdRect = td.getBoundingClientRect();
        for (const link of td.querySelectorAll<HTMLElement>("a")) {
          const linkRect = link.getBoundingClientRect();
          if (linkRect.right > tdRect.right + 1 || linkRect.left < tdRect.left - 1) {
            problems.push(`Action link "${link.textContent.trim()}" clips outside Actions cell`);
          }
        }
      }
    }
    return problems;
  }, options.desktop);
  expect(issues, `Table overflow/clipping (${context})`).toEqual([]);
}

export async function assertAxeClean(page: Page, includeSelector: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    // Flush any theme-switch CSS transitions (e.g. button background-color)
    // before Axe measures computed contrast ratios.
    await page.evaluate(() => {
      for (const animation of document.getAnimations()) {
        const timing = animation.effect?.getTiming();
        if (timing !== undefined && timing.iterations !== Number.POSITIVE_INFINITY) {
          animation.finish();
        }
      }
    });
    const results = await new AxeBuilder({ page }).include(includeSelector).analyze();
    expect(results.violations, `Axe violations in ${colorScheme} mode`).toEqual([]);
  }
}

export async function assertZeroLeakedAnimationsAndClips(
  page: Page,
  context: string,
): Promise<void> {
  // Wait for any actively running finite Web Animations (e.g. 240ms row expansion) and their
  // microtask clip-unwrap cleanup to settle, then verify zero clips or finished animations leaked.
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const running = document.getAnimations().filter((animation) => {
            const timing = animation.effect?.getTiming();
            return (
              timing !== undefined &&
              timing.iterations !== Number.POSITIVE_INFINITY &&
              animation.playState === "running"
            );
          }).length;
          const clips = document.querySelectorAll('[class*="ops-job-motion-clip"]').length;
          return running + clips;
        }),
      { timeout: 2500, message: `Finite animations or motion clips did not settle (${context})` },
    )
    .toBe(0);
  const leaked = await page.evaluate(() => {
    const finiteAnimations = document
      .getAnimations()
      .filter((animation) => {
        const timing = animation.effect?.getTiming();
        return timing !== undefined && timing.iterations !== Number.POSITIVE_INFINITY;
      })
      .map((animation) => animation.playState);
    const clips = document.querySelectorAll('[class*="ops-job-motion-clip"]').length;
    return { finiteAnimations, clips };
  });
  expect(leaked.clips, `Leaked .ops-job-motion-clip wrappers (${context})`).toBe(0);
  expect(
    leaked.finiteAnimations.filter((state) => state === "finished").length,
    `Leaked finished Web Animations (${context})`,
  ).toBe(0);
}

export async function assertDesktopAndMobileInvariants(
  page: Page,
  includeSelector: string,
  label: string,
): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await assertZeroHorizontalOverflow(page, `${label} desktop 1280px`);
  await assertZeroTableClipping(page, `${label} desktop 1280px`, { desktop: true });
  await assertAxeClean(page, includeSelector);
  await assertZeroLeakedAnimationsAndClips(page, `${label} desktop 1280px`);

  await page.setViewportSize({ width: 390, height: 844 });
  await assertZeroHorizontalOverflow(page, `${label} mobile 390px`);
  await assertZeroTableClipping(page, `${label} mobile 390px`, { desktop: false });
}
