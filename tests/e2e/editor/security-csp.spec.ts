import { expect, test, type APIRequestContext } from "@playwright/test";

async function fallbackPolicy(request: APIRequestContext) {
  // The HMR namespace bypasses the document proxy, exposing Next's static fallback policy.
  const response = await request.get("/_next/static/_next/hmr/csp-probe.js");
  expect(response.status()).toBe(404);
  const csp = response.headers()["content-security-policy"];
  expect(csp).toBeTruthy();
  expect(csp).not.toContain("nonce-");
  return csp;
}

test("Static fallback responses allow HTTPS images without widening script sources", async ({
  request,
}) => {
  const csp = await fallbackPolicy(request);
  expect(csp.split("; ")).toContain("img-src 'self' data: blob: https:");
  expect(csp.split("; ")).toContain("script-src 'self' 'unsafe-eval'");
  expect(csp.split("; ")).toContain("script-src-attr 'none'");
  expect(csp.split("; ")).toContain("object-src 'none'");
  expect(csp.split("; ")).toContain("frame-ancestors 'none'");
});

test("Browser permits HTTPS images but blocks inline scripts under the fallback policy", async ({
  page,
  request,
}, testInfo) => {
  const csp = await fallbackPolicy(request);
  const imageUrls = [
    "https://images.example.test/pixel.png",
    "https://other.example.test/pixel.png",
  ];
  const fetched: string[] = [];
  await page.route("https://**/pixel.png", async (route) => {
    fetched.push(route.request().url());
    await route.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      ),
    });
  });
  // Apply the real fallback response policy to a controlled HTML document, not the app policy.
  await page.route("**/_next/static/csp-probe.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      headers: { "content-security-policy": csp },
      body: `<!doctype html><title>Fallback image policy</title>
        <h1>HTTPS images</h1>
        ${imageUrls.map((url) => `<img alt="HTTPS image" width="64" height="64" src="${url}">`).join("")}
        <script>document.body.dataset.inlineScript = 'executed'</script>
        <img alt="Inline handler probe" src="data:image/png;base64,invalid" onerror="document.body.dataset.inlineHandler = 'executed'">`,
    }),
  );
  await page.goto("/_next/static/csp-probe.html");
  await expect
    .poll(() =>
      page
        .locator('img[alt="HTTPS image"]')
        .evaluateAll((images) =>
          images.every((image) => (image as HTMLImageElement).naturalWidth === 1),
        ),
    )
    .toBe(true);
  expect(fetched.sort()).toEqual([...imageUrls].sort());
  await expect(page.locator("body")).not.toHaveAttribute("data-inline-script");
  await expect(page.locator("body")).not.toHaveAttribute("data-inline-handler");
  await page.screenshot({ path: testInfo.outputPath("fallback-https-images.png") });
});
