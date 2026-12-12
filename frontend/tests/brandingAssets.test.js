import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const publicDir = resolve("public");
const projectRoot = resolve("..");

function pngDimensions(path) {
  const data = readFileSync(path);
  assert.equal(data.toString("hex", 0, 8), "89504e470d0a1a0a", `${path} is a PNG`);
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

test("public SmartPal logo files exactly match the supplied branding assets", () => {
  for (const filename of ["smartpal-logo1.png", "smartpal-logo2.png"]) {
    assert.deepEqual(
      readFileSync(resolve(publicDir, filename)),
      readFileSync(resolve(projectRoot, "branding", filename)),
      `${filename} is copied without altering the supplied logo`
    );
  }
});

test("favicon, Apple touch icon and manifest icon paths resolve to sized icon variants", () => {
  const html = readFileSync(resolve("index.html"), "utf8");
  assert.match(html, /rel="icon"[^>]+href="\/smartpal-icon-48\.png"/);
  assert.match(html, /rel="apple-touch-icon"[^>]+href="\/smartpal-icon-180\.png"/);
  assert.match(html, /rel="manifest"[^>]+href="\/manifest\.webmanifest"/);

  const manifest = JSON.parse(readFileSync(resolve(publicDir, "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.name, "SmartPal 2.0 - AI Study Assistant");
  for (const icon of manifest.icons) {
    assert.ok(readFileSync(resolve(publicDir, icon.src.slice(1))));
    const dimensions = pngDimensions(resolve(publicDir, icon.src.slice(1)));
    assert.equal(`${dimensions.width}x${dimensions.height}`, icon.sizes);
  }
  assert.deepEqual(pngDimensions(resolve(publicDir, "smartpal-icon-48.png")), { width: 48, height: 48 });
  assert.deepEqual(pngDimensions(resolve(publicDir, "smartpal-icon-180.png")), { width: 180, height: 180 });
});

test("login and app identity reference the appropriate supplied logo", () => {
  const login = readFileSync(resolve("src/components/auth/LoginScreen.jsx"), "utf8");
  const sidebar = readFileSync(resolve("src/components/layout/Sidebar.jsx"), "utf8");
  const mobileHeader = readFileSync(resolve("src/components/layout/MobileTopBar.jsx"), "utf8");

  assert.match(login, /src="\/smartpal-logo2\.png"/);
  assert.match(sidebar, /src="\/smartpal-logo1\.png"/);
  assert.match(mobileHeader, /src="\/smartpal-logo1\.png"/);
  assert.match(readFileSync(resolve("index.html"), "utf8"), /content="\/smartpal-logo2\.png"/);
});
