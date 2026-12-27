// FR-B6 / ISSUE-22: CI must build and test every app the repo ships.
// Pin contract: the android matrix job covers hello-app, the compose-starter
// template and vuln-app with assembleDebug + testDebugUnitTest + lintDebug, and
// an instrumented job runs connectedDebugAndroidTest on one API level (36).
// (Screenshot/a11y + Maestro CI jobs are the FR-B2 layer-3 slice, later.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const ci = readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8');
const versions = readFileSync(path.join(REPO, 'versions.env'), 'utf8');

const matrixJob = ci.slice(ci.indexOf('android-matrix'));

// ISSUE-160: CI invokes one shared verifier; its mandatory gates are tested
// in test/verify-contract.test.mjs so Linux and Windows cannot drift apart.
test('mcp job runs the shared verifier (issues 71, 135, 160)', () => {
  const mcp = ci.slice(ci.indexOf('mcp:'), ci.indexOf('mcp-windows:'));
  assert.ok(mcp.includes('node scripts/verify.mjs'), 'mcp job must run the shared verifier');
});

test('mcp-windows job runs the same shared verifier (issue 160)', () => {
  const win = ci.slice(ci.indexOf('mcp-windows:'), ci.indexOf('android-matrix:'));
  assert.ok(win.includes('node scripts/verify.mjs'), 'Windows must run the same verifier');
});

test('Windows CI checks script roots from a path with spaces (issue 183)', () => {
  const win = ci.slice(ci.indexOf('mcp-windows:'), ci.indexOf('android-matrix:'));
  assert.match(win, /Open Droid checkout/, 'a spaced checkout path is required');
  assert.match(win, /scripts\/doctor-json\.mjs/, 'doctor CLI must run there');
  assert.match(win, /scripts\/uninstall\.mjs.*--dry-run/, 'uninstall CLI must run there');
  assert.match(win, /installation\.root.*ne.*expected/, 'doctor root must be asserted');
});
// ISSUE-162: superseded PR runs are cancelled, but main/release runs are not.
test('workflow concurrency keys PRs separately from main and releases (issue 162)', () => {
  const topBlock = ci.slice(0, ci.indexOf('mcp:'));
  assert.match(topBlock, /concurrency:/, 'ci.yml must declare a concurrency group');
  assert.match(topBlock, /github\.workflow/, 'groups must be keyed by workflow');
  assert.match(topBlock, /github\.event\.pull_request\.number/, 'PR runs key on PR identity');
  assert.match(topBlock, /format\('\{0\}-pr-\{1\}',\s*github\.workflow,\s*github\.event\.pull_request\.number\)/, 'PR group combines workflow and PR identity');
  assert.match(topBlock, /cancel-in-progress:/, 'PR cancellation must be explicit');
  assert.doesNotMatch(topBlock, /cancel-in-progress:\s*true\s*$/m, 'main pushes must not be cancelled');
  const releases = readFileSync(path.join(REPO, '.github/workflows/release.yml'), 'utf8');
  assert.match(releases, /concurrency:/, 'release runs need a separate group');
  assert.match(releases, /github\.workflow/, 'release groups must be keyed by workflow');
  assert.match(releases, /github\.ref/, 'release groups must be keyed by ref');
  assert.doesNotMatch(releases, /cancel-in-progress:\s*true/, 'release runs must not be cancelled');
});

test('guardrail skip exception is scoped to the skip line (issue 135)', () => {
  const source = readFileSync(path.join(REPO, 'scripts/check-guardrails.mjs'), 'utf8');
  assert.ok(!source.includes('text.includes("process.platform")'), 'a platform mention elsewhere in the file must not whitelist every skip');
});
test('android-matrix job covers every shipped app', () => {
  assert.ok(/android-matrix:/.test(ci), 'android-matrix job must exist');
  assert.ok(ci.indexOf('android-matrix') > ci.indexOf('app-build'), 'matrix must come after the old app-build job (or replace it)');
  for (const app of ['hello-compose', 'compose-starter', 'vuln-app']) {
    assert.ok(matrixJob.includes(app), `matrix must include ${app}`);
  }
  // Regression pin (CI run 42685876691): the hello-compose entry lacked the
  // examples/ prefix and `cd hello-compose` failed on the runner. Every
  // app-dir entry must be a real directory containing a gradle app module.
  const entries = [...matrixJob.matchAll(/^\s{10}(- .+)$/gm)].map((m) => m[1].slice(2));
  const appDirs = entries.filter((entry) => !entry.startsWith("'") && !entry.includes(':'));
  assert.ok(appDirs.length >= 3, `matrix must list app dirs, found: ${appDirs.join(', ')}`);
  for (const dir of appDirs) {
    assert.ok(existsSync(path.join(REPO, dir, 'app/build.gradle.kts')), `matrix entry ${dir} must be an app directory with app/build.gradle.kts`);
  }
});

test('android-instrumented job grants KVM before booting the emulator', () => {
  assert.ok(ci.includes('99-kvm4all.rules'), 'the KVM udev rule must be installed (run 42685876691: software-mode emulator caused a startup ANR reported as "Process crashed")');
  assert.ok(ci.includes('test -w /dev/kvm'), 'the job must fail closed if KVM is still not writable');
});

test('android-matrix runs assembleDebug + testDebugUnitTest + lintDebug', () => {
  for (const task of ['assembleDebug', 'testDebugUnitTest', 'lintDebug']) {
    assert.match(matrixJob, new RegExp(task), `matrix steps must run ${task}`);
  }
  assert.ok(matrixJob.includes('-Proborazzi.test.verify=true'), 'template goldens must be verified in CI (FR-B2 slice 2)');
  assert.ok(!ci.includes('--offline'), 'CI resolves online — the offline guarantee is the vendored toolchain, not CI');
});

test('android-instrumented job runs connected tests on API 36', () => {
  assert.ok(ci.includes('android-instrumented:'), 'android-instrumented job must exist');
  const inst = ci.slice(ci.indexOf('android-instrumented:'), ci.indexOf('docker:'));
  assert.ok(inst.includes('connectedDebugAndroidTest'), 'must run connectedDebugAndroidTest');
  assert.ok(inst.includes('android-36') || inst.includes('sysimg'), 'must target API 36');
  assert.ok(inst.includes('runs-on: ubuntu-latest'), 'emulator job must be ubuntu (KVM)');
});

// FR-B2 slice 3 / M2 exit criterion: "at least one committed Maestro flow run
// in CI". The template ships a smoke flow; the instrumented emulator session
// runs it after the connected test.
test('template ships a committed Maestro smoke flow (FR-B2 slice 3)', () => {
  const flowPath = path.join(REPO, 'templates/compose-starter/maestro/smoke.yaml');
  assert.ok(existsSync(flowPath), 'maestro/smoke.yaml must ship in the template');
  const flow = readFileSync(flowPath, 'utf8');
  assert.match(flow, /appId:\s*com\.example\.starter/, 'the flow must target the template app id');
  assert.match(flow, /launchApp/, 'the flow must launch the app');
  assert.match(flow, /assertVisible/, 'the flow must assert real UI content');
});

test('CI runs the Maestro smoke flow in the emulator session (FR-B2 slice 3)', () => {
  const inst = ci.slice(ci.indexOf('android-instrumented:'), ci.indexOf('docker:'));
  assert.ok(inst.includes('node scripts/maestro-smoke.mjs'), 'the emulator job must call the flow runner');
  assert.ok(inst.includes(':app:installDebug'), 'the app must be reinstalled before the flow (AGP uninstalls after connected tests)');
  const flow = readFileSync(path.join(REPO, 'scripts/maestro-smoke.mjs'), 'utf8');
  assert.match(flow, /"maestro", "test"/, 'the runner must invoke the Maestro CLI');
  assert.match(flow, /templates\/compose-starter\/maestro\/smoke\.yaml/, 'the committed flow must be used');
});

test('CI uploads bounded Maestro diagnostics for failed or flaky runs (issue 161)', () => {
  const inst = ci.slice(ci.indexOf('android-instrumented:'), ci.indexOf('docker:'));
  assert.match(inst, /actions\/upload-artifact@[0-9a-f]{40}/, 'diagnostics need a pinned upload action');
  assert.match(inst, /path:\s*maestro-artifacts\//, 'upload the runner artifacts');
  assert.match(inst, /retention-days:\s*\d+/, 'artifact retention must be bounded');
  assert.match(inst, /if:\s*always\(\)/, 'upload must run after a failure too');
});

test('maestro driver startup timeout is in milliseconds and the driver port is pinned (runs 43162090162)', () => {
  const flow = readFileSync(path.join(REPO, 'scripts/maestro-smoke.mjs'), 'utf8');
  // AndroidDriver.getStartupTimeout parses milliseconds with no unit
  // conversion; a seconds-looking 180 gives a 180 ms awaitLaunch window.
  for (const m of flow.matchAll(/MAESTRO_DRIVER_STARTUP_TIMEOUT["']?\s*[:=]\s*["']?(\d+)/g)) {
    assert.ok(Number(m[1]) >= 60000, `driver startup timeout must be milliseconds (got ${m[1]})`);
  }
  const port = flow.match(/"--driver-host-port",\s*"(\d+)"/);
  assert.ok(port, 'the driver port must be pinned (upstream maestro #3684)');
  assert.ok(Number(port[1]) < 32768, 'the pinned driver port must be below the 32768-60999 device ephemeral range');
});

// ---------------------------------------------------------------------------
// Issue 72 [security]: workflow hardening — least-privilege permissions,
// SHA-pinned actions, gated publishing with provenance.
// ---------------------------------------------------------------------------

const rel = readFileSync(path.join(REPO, '.github/workflows/release.yml'), 'utf8');

test('workflows declare least-privilege permissions (issue 72)', () => {
  const topBlock = ci.slice(0, ci.indexOf('mcp:'));
  assert.match(topBlock, /permissions:\s*\n\s*contents: read/, 'ci.yml must set a workflow-level least-privilege permissions block');
  assert.match(rel, /permissions:/, 'release.yml must declare explicit permissions');
  assert.match(rel.slice(rel.indexOf('npm:')), /contents: read/, 'the npm publish job must not get broad default permissions');
  assert.match(rel.slice(rel.indexOf('npm:')), /id-token: write/, 'npm provenance requires id-token: write on the publish job');
});

test('third-party actions are pinned to full commit SHAs (issue 72)', () => {
  const audit = readFileSync(path.join(REPO, '.github/workflows/dependency-audit.yml'), 'utf8');
  const clean = readFileSync(path.join(REPO, '.github/workflows/clean-host-install.yml'), 'utf8');
  for (const wf of [ci, rel, audit, clean]) {
    for (const m of wf.matchAll(/uses:\s*(\S+)/g)) {
      const ref = m[1];
      assert.match(ref, /@[0-9a-f]{40}( # v\d.*)?$/, `action must be SHA-pinned, got: ${ref}`);
    }
  }
});

test('publishing is gated on a validate job and uses npm provenance (issue 72)', () => {
  const npmJob = rel.slice(rel.indexOf('npm:'));
  assert.match(rel, /validate:/, 'release.yml must have an explicit validate job (build + tests)');
  assert.match(npmJob, /needs:\s*\[?['"]?validate/, 'npm publish must depend on the validate job');
  assert.match(rel.slice(rel.indexOf('docker:')), /needs:\s*\[?['"]?validate/, 'docker publish must depend on the validate job');
  assert.match(npmJob, /--provenance/, 'npm publish must enable provenance');
  assert.match(rel.slice(rel.indexOf('validate:')), /npm test/, 'the validate job must run the test suite');
  assert.match(rel.slice(rel.indexOf('docker:')), /environment:/, 'docker publish must run in a named environment (approval gate target)');
  assert.match(npmJob, /environment:/, 'npm publish must run in a named environment (approval gate target)');
});

// ---------------------------------------------------------------------------
// Issue 107 [supply-chain]: dependency and build-system changes must be
// visible in CI, fail on high risk, and route protected files to review.
// ---------------------------------------------------------------------------

test('dependency-review job inspects full history and publishes a summary (issue 107)', () => {
  assert.ok(ci.includes('dependency-review:'), 'ci.yml must define a dependency-review job');
  const job = ci.slice(ci.indexOf('dependency-review:'), ci.indexOf('mcp-windows:'));
  assert.match(job, /fetch-depth:\s*0/, 'the job needs full history to resolve a push base');
  assert.match(job, /scripts\/dependency-review\.mjs/, 'the job must run the shipped checker');
  assert.match(job, /--format markdown/, 'the job must render a human-readable report');
  assert.match(job, /--fail-on high/, 'the job must block high-risk changes');
  assert.match(job, /github\.event\.pull_request\.base\.sha/, 'pull requests must diff against the PR base');
  assert.match(job, /github\.event\.before/, 'pushes must diff against the previous commit');
  assert.match(job, /\^0\+\$/, 'new branches must fall back when the before SHA is all zeroes');
  assert.match(job, /git fetch/, 'a missing base commit must be fetched');
  assert.match(job, /GITHUB_STEP_SUMMARY/, 'the report must be published to the job summary');
  assert.match(job, /exit "\$status"/, 'the checker exit status must still fail the job');
});

test('CODEOWNERS protects dependency, build, wrapper and CI files (issue 107)', () => {
  const ownersPath = path.join(REPO, '.github/CODEOWNERS');
  assert.ok(existsSync(ownersPath), '.github/CODEOWNERS must exist');
  const owners = readFileSync(ownersPath, 'utf8');
  for (const pattern of [
    'package.json',
    '**/package.json',
    'package-lock.json',
    'build.gradle.kts',
    '**/build.gradle.kts',
    'settings.gradle.kts',
    '**/settings.gradle.kts',
    'gradle/*.versions.toml',
    'gradle/wrapper/gradle-wrapper.properties',
    'gradle/wrapper/gradle-wrapper.jar',
    'gradle/verification-metadata.xml',
    '.npmrc',
    'pom.xml',
    '.github/workflows/*.yml',
  ]) {
    assert.ok(owners.includes(pattern), `CODEOWNERS must cover ${pattern}`);
  }
  assert.match(owners, /@[A-Za-z0-9-]+/, 'CODEOWNERS must name a real owner');
});

// ISSUE-156: Android CI must consume the canonical Gradle pin from versions.env
// (never a second literal), re-verify the pinned digest after every cache
// restore, and cache with keys that invalidate when the Gradle version or any
// dependency manifest changes — no restore-keys, so a stale or corrupt entry
// can never be served.
test('Android jobs resolve, verify and cache the pinned Gradle (issue 156)', () => {
  const count = (re) => (ci.match(re) ?? []).length;

  assert.ok(
    count(/s\/\^GRADLE_VERSION=\/\/p' versions\.env/g) >= 2,
    'both Android jobs must resolve GRADLE_VERSION from versions.env',
  );
  assert.ok(
    count(/s\/\^GRADLE_SHA256=\/\/p' versions\.env/g) >= 2,
    'both Android jobs must resolve the Gradle digest from versions.env',
  );
  assert.ok(!/gradle-\d/.test(ci), 'ci.yml must not hardcode a Gradle distribution version');

  assert.ok(
    count(/uses: actions\/cache@[0-9a-f]{40} # v\d+/g) >= 4,
    'both jobs must cache the distribution and dependencies with SHA-pinned actions/cache',
  );
  assert.ok(
    count(/sha256sum -c -/g) >= 2,
    'the pinned digest must be re-verified after every cache restore',
  );

  assert.ok(
    ci.includes(
      'key: gradle-dist-${{ runner.os }}-${{ steps.gradle-pin.outputs.version }}-${{ steps.gradle-pin.outputs.digest }}',
    ),
    'distribution cache key must bind OS, Gradle version and pinned digest',
  );
  assert.ok(
    ci.includes(
      "key: gradle-guh-${{ runner.os }}-${{ github.job }}-${{ steps.gradle-pin.outputs.version }}-${{ hashFiles('**/*.gradle*', '**/gradle-wrapper.properties'",
    ),
    'dependency cache key must bind OS, job, Gradle version and dependency manifests',
  );
  assert.ok(!ci.includes('restore-keys'), 'stale cache entries must never be restored');

  assert.ok(
    count(/GITHUB_STEP_SUMMARY/g) >= 2,
    'each Android job must report the resolved version and cache hit/miss to the job summary',
  );
  assert.ok(ci.includes('tee -a'), 'the report must reach both the job log and the summary');
});

// ISSUE-157: CodeQL and the workflow/script linters must live in this
// workflow so the stable required gate can observe them. Least-privilege
// permissions, no secrets, pinned actions and tools via versions.env.

test('CodeQL covers JS/TS, Java/Kotlin and Actions with least privilege (issue 157)', () => {
  const start = ci.indexOf('  codeql:');
  assert.ok(start >= 0, 'codeql job must exist');
  const codeql = ci.slice(start, ci.indexOf('\n  static-analysis:'));

  for (const lang of ['javascript-typescript', 'java-kotlin', 'actions']) {
    assert.ok(codeql.includes(`language: ${lang}`), `${lang} must be analyzed by CodeQL`);
  }
  // Java/Kotlin in this repo is Kotlin-only across 4 independent Gradle builds
  // with no wrapper; CodeQL none-mode for java-kotlin "analyzes Java only", so
  // that leg is traced via manual build. JS/TS and Actions stay source-only.
  assert.ok(
    codeql.includes('language: java-kotlin') && codeql.includes('build-mode: manual'),
    'java-kotlin must use manual build mode so Kotlin sources are traced',
  );
  assert.ok(
    codeql.includes('language: javascript-typescript') && codeql.includes('build-mode: none'),
    'javascript-typescript must use source-only build mode',
  );
  assert.ok(
    codeql.includes('language: actions') && codeql.includes("build-mode: 'none'"),
    'actions must use source-only build mode',
  );
  for (const dir of [
    'examples/hello-compose',
    'examples/packs-reference',
    'examples/vuln-app',
    'templates/compose-starter',
  ]) {
    assert.ok(codeql.includes(dir), `java-kotlin manual build must compile ${dir}`);
  }
  assert.match(
    codeql,
    /uses: github\/codeql-action\/init@[0-9a-f]{40} # v\d+/,
    'codeql-action init must be SHA-pinned per repository policy',
  );
  assert.match(
    codeql,
    /uses: github\/codeql-action\/analyze@[0-9a-f]{40} # v\d+/,
    'codeql-action analyze must be SHA-pinned per repository policy',
  );
  assert.ok(codeql.includes('category: /language:'), 'matrix legs must upload distinct categories');

  assert.match(codeql, /security-events: write/, 'uploading SARIF requires security-events: write');
  assert.match(codeql, /contents: read/, 'contents must stay read-only');
  for (const verb of ['contents: write', 'pull-requests: write', 'actions: write', 'packages: write']) {
    assert.ok(!codeql.includes(verb), `codeql job must not grant ${verb}`);
  }
  assert.ok(!codeql.includes('secrets.'), 'codeql job must not reference secrets (fork PR safety)');

  assert.match(ci, /branches: \[main\]/, 'push to main must trigger analysis');
  assert.ok(ci.includes('pull_request:'), 'pull requests must trigger analysis');
  assert.ok(ci.includes('workflow_dispatch:'), 'manual full analysis must be available');
});

test('static-analysis job pins and runs actionlint, shellcheck and PSScriptAnalyzer (issue 157)', () => {
  const start = ci.indexOf('  static-analysis:');
  assert.ok(start >= 0, 'static-analysis job must exist');
  const stat = ci.slice(start, ci.indexOf('\n  required:'));

  for (const name of [
    'ACTIONLINT_VERSION',
    'ACTIONLINT_SHA256',
    'SHELLCHECK_VERSION',
    'SHELLCHECK_SHA256',
    'PSSCRIPTANALYZER_VERSION',
  ]) {
    assert.ok(
      stat.includes(`s/^${name}=//p' versions.env`),
      `${name} must be resolved from versions.env, not hardcoded`,
    );
  }
  assert.ok(
    (stat.match(/sha256sum -c -/g) ?? []).length >= 2,
    'both binary downloads must be digest-verified',
  );
  assert.ok(!/download\/v\d/.test(stat.replace(/download\/v\$\{[^}]+\}/g, '')),
    'download URLs must be built from resolved versions, not literals');
  assert.ok(stat.includes('actionlint'), 'actionlint must validate the workflows');
  assert.ok(
    stat.includes('--severity=warning'),
    'shellcheck must fail on warnings (documented severity policy)',
  );
  assert.ok(stat.includes('Invoke-ScriptAnalyzer'), 'PSScriptAnalyzer must analyze PowerShell');
  assert.ok(
    stat.includes('PSSA_VERSION') && stat.includes('RequiredVersion'),
    'PSScriptAnalyzer must be version-pinned',
  );
  assert.ok(
    /git ls-files[^\n]*\*\.ps1/.test(stat) && /exit 1/.test(stat),
    'an empty PowerShell file set must fail loudly, not silently pass',
  );
  assert.ok(!stat.includes('secrets.'), 'static-analysis job must not reference secrets');
});

test('versions.env pins the static-analysis toolchain (issue 157)', () => {
  for (const [name, pattern] of [
    ['ACTIONLINT_VERSION', /^1\.\d+\.\d+$/m],
    ['ACTIONLINT_SHA256', /^[0-9a-f]{64}$/m],
    ['SHELLCHECK_VERSION', /^0\.\d+\.\d+$/m],
    ['SHELLCHECK_SHA256', /^[0-9a-f]{64}$/m],
    ['PSSCRIPTANALYZER_VERSION', /^\d+\.\d+\.\d+$/m],
  ]) {
    const match = versions.match(new RegExp(`^${name}=(.+)$`, 'm'));
    assert.ok(match, `${name} missing from versions.env`);
    assert.match(match[1], pattern, `${name} has an unexpected value`);
  }
});

test('required gate needs every mandatory job including the security analyses (issues 98, 157)', () => {
  const req = ci.slice(ci.indexOf('  required:'));
  for (const job of [
    'mcp',
    'mcp-windows',
    'android-matrix',
    'android-instrumented',
    'docker',
    'dependency-review',
    'codeql',
    'static-analysis',
    'installer-lifecycle',
  ]) {
    assert.ok(req.includes(`      - ${job}`), `required must need ${job}`);
  }
});

test('installer lifecycle runs deterministically on all supported hosts in PR CI (issue 159)', () => {
  const start = ci.indexOf('  installer-lifecycle:');
  assert.ok(start >= 0, 'installer-lifecycle job must exist');
  const job = ci.slice(start, ci.indexOf('\n  required:'));
  for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) {
    assert.ok(job.includes(os), `lifecycle matrix must include ${os}`);
  }
  assert.match(job, /node scripts\/installer-lifecycle\.mjs/, 'deterministic harness must run');
  assert.match(job, /scripts\/install\.sh --dry-run/, 'POSIX native entry point must be exercised');
  assert.match(job, /scripts\/install\.ps1 -DryRun/, 'PowerShell native entry point must be exercised');
  assert.match(job, /shell:\s*pwsh/, 'Windows entry point must run in native PowerShell');
});

test('real-download clean-host lane runs only on schedule/manual dispatch (issue 159)', () => {
  const clean = readFileSync(path.join(REPO, '.github/workflows/clean-host-install.yml'), 'utf8');
  assert.match(clean, /schedule:/, 'clean-host lane must be scheduled');
  assert.match(clean, /workflow_dispatch:/, 'clean-host lane must be runnable manually');
  assert.ok(!clean.includes('pull_request:'), 'real downloads must not run on every PR');
  assert.match(clean, /permissions:\s*\n\s*contents: read/, 'workflow must stay least-privilege');
  for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) {
    assert.ok(clean.includes(os), `clean-host matrix must include ${os}`);
  }
  assert.match(clean, /[\\/]scripts[\\/]install\.sh"\s+--profile core --yes/, 'Linux/macOS must use install.sh');
  assert.match(clean, /[\\/]scripts[\\/]install\.ps1"\s+-Profile core -Yes/, 'Windows must use native PowerShell');
  assert.match(clean, /git archive --format=tar\.gz/, 'clean-host runs from a candidate release artifact');
  assert.match(clean, /scripts\/doctor-json\.mjs/, 'clean-host install must be checked by doctor');
  assert.match(clean, /doctor-01-install\.json/, 'doctor report from install must be preserved');
  assert.match(clean, /clean-host-stage\.mjs/, 'staged interruption must be exercised');
  assert.match(clean, /install-recovery\.log/, 'upgrade/recovery output must be captured');
  assert.match(clean, /doctor-02-recovery\.json/, 'doctor report after recovery must be preserved');
  assert.match(
    clean,
    /actions\/upload-artifact@[0-9a-f]{40}/,
    'clean-host logs and reports must be uploaded with a pinned action',
  );
  assert.match(clean, /if: always\(\)/, 'reports must be uploaded even after a failure');
  assert.ok(!/\bneeds:/.test(clean), 'clean-host lane must not block PRs');
});

test('shellcheck suppressions carry an explanatory comment (issue 157)', () => {
  const files = execFileSync('git', ['ls-files', '--', '*.sh'], {
    cwd: REPO,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  assert.ok(files.length > 0, 'repo must track shell scripts');
  for (const file of files) {
    const lines = readFileSync(path.join(REPO, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (!line.includes('shellcheck disable=')) return;
      const directive = line.match(/shellcheck disable=SC\d+(?:\s*,\s*SC\d+)*/);
      assert.ok(directive, `${file}:${index + 1} unparseable shellcheck directive`);
      const rest = line.slice(line.indexOf(directive[0]) + directive[0].length);
      const sameLineReason = /#\s*\S/.test(rest);
      const previous = index > 0 ? lines[index - 1].trim() : '';
      const previousReason = /^#\s+\S{4,}/.test(previous);
      assert.ok(
        sameLineReason || previousReason,
        `${file}:${index + 1} shellcheck suppression needs a reason comment`,
      );
    });
  }
});
