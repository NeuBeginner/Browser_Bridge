/**
 * Human-like behavioral layer for Playwright:
 * - randomized delays
 * - smooth Bezier mouse movements with jitter
 * - natural scrolling with pauses
 * - human-like click & pre-action presence simulation
 */

export function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function randomFloat(min, max) {
  return Math.random() * (max - min) + min;
}

/**
 * Triangular-like distribution centered around (min + max) / 2 for more natural timing.
 */
export async function humanDelay(minMs = 250, maxMs = 900) {
  const r = (Math.random() + Math.random()) / 2;
  const delay = Math.round(minMs + r * (maxMs - minMs));
  await new Promise((resolve) => setTimeout(resolve, delay));
  return delay;
}

/**
 * Smoothly moves the mouse from (fromX, fromY) to (toX, toY) along a randomized cubic Bezier curve.
 */
export async function humanMouseMove(page, toX, toY, options = {}) {
  const from = options.from ?? {
    x: randomInt(100, 400),
    y: randomInt(100, 300),
  };
  const steps = options.steps ?? randomInt(18, 34);

  const dx = toX - from.x;
  const dy = toY - from.y;
  const spread = Math.max(40, Math.min(220, Math.hypot(dx, dy) * 0.35));

  const cp1 = {
    x: from.x + dx * randomFloat(0.2, 0.45) + randomFloat(-spread, spread),
    y: from.y + dy * randomFloat(0.2, 0.45) + randomFloat(-spread, spread),
  };
  const cp2 = {
    x: from.x + dx * randomFloat(0.55, 0.85) + randomFloat(-spread, spread),
    y: from.y + dy * randomFloat(0.55, 0.85) + randomFloat(-spread, spread),
  };

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    // Ease-in-out cubic progression
    const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const u = 1 - eased;

    const x =
      u * u * u * from.x +
      3 * u * u * eased * cp1.x +
      3 * u * eased * eased * cp2.x +
      eased * eased * eased * toX +
      (i < steps ? randomFloat(-1.2, 1.2) : 0);

    const y =
      u * u * u * from.y +
      3 * u * u * eased * cp1.y +
      3 * u * eased * eased * cp2.y +
      eased * eased * eased * toY +
      (i < steps ? randomFloat(-1.2, 1.2) : 0);

    await page.mouse.move(Math.round(x), Math.round(y));
    await new Promise((resolve) => setTimeout(resolve, randomInt(8, 22)));
  }

  return { x: toX, y: toY };
}

/**
 * Scrolls the page in multiple natural increments with short reading pauses.
 */
export async function humanScroll(page, options = {}) {
  const totalDistance = options.distance ?? randomInt(320, 780);
  const direction = options.direction === 'up' ? -1 : 1;
  const chunks = options.chunks ?? randomInt(3, 6);

  let scrolled = 0;
  for (let i = 0; i < chunks; i++) {
    const remaining = totalDistance - scrolled;
    const step =
      i === chunks - 1
        ? remaining
        : Math.round((remaining / (chunks - i)) * randomFloat(0.7, 1.3));

    if (step !== 0) {
      await page.mouse.wheel(0, step * direction);
      scrolled += step;
    }
    await humanDelay(140, 420);
  }
}

/**
 * Moves mouse smoothly to an element, hovers briefly, and clicks.
 */
export async function humanClick(page, selector, options = {}) {
  const locator = page.locator(selector).first();
  await locator.scrollIntoViewIfNeeded();
  await humanDelay(150, 400);

  const box = await locator.boundingBox();
  if (!box) {
    throw new Error(`Element not visible for humanClick: ${selector}`);
  }

  const targetX = Math.round(box.x + box.width * randomFloat(0.25, 0.75));
  const targetY = Math.round(box.y + box.height * randomFloat(0.25, 0.75));

  await humanMouseMove(page, targetX, targetY, options);
  await humanDelay(80, 240);
  await page.mouse.down();
  await humanDelay(45, 115);
  await page.mouse.up();
}

/**
 * Simulates natural user presence on a newly loaded page (initial pause,
 * smooth mouse movements, and gentle scroll down/up).
 */
export async function simulateHumanPresence(page) {
  const viewport = page.viewportSize() ?? { width: 1366, height: 768 };

  await humanDelay(450, 1100);

  const p1 = await humanMouseMove(
    page,
    randomInt(Math.round(viewport.width * 0.2), Math.round(viewport.width * 0.7)),
    randomInt(Math.max(200, Math.round(viewport.height * 0.35)), Math.round(viewport.height * 0.7)),
    { from: { x: randomInt(40, 180), y: randomInt(220, 340) } },
  );

  await humanDelay(250, 650);
  await humanScroll(page, { distance: randomInt(250, 520), direction: 'down' });
  await humanDelay(300, 750);

  await humanMouseMove(
    page,
    randomInt(Math.round(viewport.width * 0.3), Math.round(viewport.width * 0.8)),
    randomInt(Math.max(200, Math.round(viewport.height * 0.35)), Math.round(viewport.height * 0.7)),
    { from: p1 },
  );

  await humanDelay(200, 500);
  await humanScroll(page, { distance: randomInt(120, 260), direction: 'up', chunks: 2 });
  await humanDelay(250, 600);
}
