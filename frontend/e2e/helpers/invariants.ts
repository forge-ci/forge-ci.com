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

export async function assertDesktopAndMobileInvariants(
  page: Page,
  includeSelector: string,
  label: string,
): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await assertZeroHorizontalOverflow(page, `${label} desktop 1280px`);
  await assertAxeClean(page, includeSelector);

  await page.setViewportSize({ width: 390, height: 844 });
  await assertZeroHorizontalOverflow(page, `${label} mobile 390px`);
}
