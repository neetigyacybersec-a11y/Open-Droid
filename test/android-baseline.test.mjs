// ISSUE-121: the mobile baseline is API 36 — Google Play's target requirement
// since 31 Aug 2026 (extension deadline 1 Nov 2026 passed). Every shipped app
// and every install path (setup, Docker, CI) must agree on one toolchain:
// AGP 8.9.1, Gradle 8.11.1, platform android-36, build-tools 36.0.0.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "..");
const read = (name) => readFileSync(resolve(REPO, name), "utf8");
const versions = read("versions.env");
const ci = read(".github/workflows/ci.yml");
const dockerfile = read("Dockerfile");

function pin(name) {
  const match = versions.match(new RegExp(`^${name}=(.+)$`, "m"));
  assert.ok(match, `${name} missing from versions.env`);
  return match[1];
}

const AGP = "8.9.1";
const GRADLE = "8.11.1";

test("shipped mobile apps target API 36 with AGP 8.9.1", () => {
  for (const file of [
    "templates/compose-starter/app/build.gradle.kts",
    "examples/hello-compose/app/build.gradle.kts",
    "examples/vuln-app/app/build.gradle.kts",
    "examples/packs-reference/app/build.gradle.kts",
  ]) {
    const source = read(file);
    assert.match(source, /compileSdk = 36/, `${file} must set compileSdk = 36`);
    assert.match(source, /targetSdk = 36/, `${file} must set targetSdk = 36`);
  }
  for (const file of [
    "templates/compose-starter/build.gradle.kts",
    "examples/hello-compose/build.gradle.kts",
    "examples/vuln-app/build.gradle.kts",
    "examples/packs-reference/build.gradle.kts",
  ]) {
    assert.match(
      read(file),
      new RegExp(`com\\.android\\.application"\\) version "${AGP}"`),
      `${file} must pin AGP ${AGP}`,
    );
  }
});

test("versions.env pins the API 36 toolchain", () => {
  assert.equal(pin("ANDROID_PLATFORM"), "android-36");
  assert.equal(pin("ANDROID_BUILD_TOOLS"), "36.0.0");
  assert.equal(pin("GRADLE_VERSION"), GRADLE);
  assert.match(pin("GRADLE_SHA256"), /^[0-9a-f]{64}$/);
  assert.equal(pin("AVD_NAME"), "Pixel_9_API_36");
});

test("CI installs the same platform, build-tools and Gradle as versions.env", () => {
  assert.ok(
    ci.includes(
      `platforms;${pin("ANDROID_PLATFORM")} build-tools;${pin("ANDROID_BUILD_TOOLS")} platform-tools`,
    ),
    "CI SDK packages must match versions.env",
  );
  // ISSUE-156: CI must consume the canonical pin, not repeat it — a second
  // literal would drift from versions.env the first time either changes.
  assert.ok(
    ci.includes("s/^GRADLE_VERSION=//p' versions.env"),
    "CI must resolve Gradle from versions.env",
  );
  assert.ok(
    ci.includes("s/^GRADLE_SHA256=//p' versions.env"),
    "CI must resolve the Gradle digest from versions.env",
  );
  assert.ok(!/gradle-\d/.test(ci), "CI must not hardcode a Gradle distribution version");
  assert.ok(ci.includes("api-level: 36"), "instrumented job must run an API 36 emulator");
  assert.ok(
    ci.includes("Instrumented Compose test on API 36 emulator"),
    "instrumented step name must say API 36",
  );
});

test("Docker installs the same platform, build-tools and system image", () => {
  assert.match(
    dockerfile,
    new RegExp(`ENV ANDROID_BUILD_TOOLS=${pin("ANDROID_BUILD_TOOLS")}$`, "m"),
    "Dockerfile build-tools must match versions.env",
  );
  assert.match(
    dockerfile,
    /system-images;\$\{ANDROID_PLATFORM\};default;x86_64/,
    "Docker system image must come from versions.env",
  );
  assert.ok(!dockerfile.includes("android-35"), "Dockerfile must not reference the old image");
});

test("documentation no longer advertises the API 35 baseline", () => {
  assert.ok(!read("README.md").includes("AGP 8.7.2"), "README must show the new AGP");
  assert.ok(
    !read("docs/troubleshooting.md").includes("Template uses AGP 8.7.2"),
    "troubleshooting must match the new template stack",
  );
});
