# CI Gradle caching

The `android-matrix` and `android-instrumented` jobs in
`.github/workflows/ci.yml` provision Gradle from `versions.env` (the canonical
toolchain manifest) and cache two artifacts. This document defines what is
cached, how the keys invalidate, and how to recover from a corrupt entry.

## What is cached

| Entry | Path | Key |
| --- | --- | --- |
| Gradle distribution zip | `~/.gradle-dist/gradle-<version>-bin.zip` | `gradle-dist-${{ runner.os }}-<version>-<sha256>` |
| Gradle dependency/build caches | `~/.gradle/caches` | `gradle-guh-${{ runner.os }}-<job>-<version>-<manifest-hash>` |

Both keys are built in the workflow from `steps.gradle-pin` (which reads
`GRADLE_VERSION` and `GRADLE_SHA256` out of `versions.env`) plus
`hashFiles('**/*.gradle*', '**/gradle-wrapper.properties', 'gradle/*.versions.toml')`
for the dependency entry. `actions/cache` is pinned to a reviewed full commit
SHA, per repository policy.

## Integrity: a cache hit never bypasses verification

The provisioning step runs `sha256sum -c` against the `versions.env` digest on
**every** run, after any cache restore and before the distribution is
unzipped. Only the verifiable zip is cached; the extracted tree is rebuilt from
the verified zip each run, so a restored entry is trusted only after it
satisfies the pinned digest.

## Invalidation

Keys are exact — the workflow sets **no `restore-keys`**, by design:

- A Gradle version or digest change (`versions.env`) produces new keys.
- Any change to a Gradle manifest (`*.gradle*`, wrapper properties, version
  catalogs) produces a new dependency-cache key.
- Because nothing prefix-matches, a stale, partial or corrupt entry can never
  be restored; the worst case is a cache miss and a cold download.

`actions/cache` writes on the run's branch; GitHub's cache scoping makes
default-branch (`main`) entries readable from every branch, while other
branches only read their own entries plus `main`.

## What is not cached, and why

- **Android SDK packages** (`platforms;android-36`, `build-tools;36.0.0`) are
  installed fresh by `sdkmanager` in every job. The install is tens of
  seconds; caching it would add a second key surface (SDK package set +
  build-tools revision) for little gain and a risk of restoring an incompatible
  package set. There is therefore no SDK cache to invalidate.
- **Gradle wrapper state** — no shipped project uses the Gradle Wrapper; CI
  runs the pinned distribution from `PATH`. The dependency-cache key already
  hashes `**/gradle-wrapper.properties` so a future wrapper lands in the
  invalidation contract without a workflow change.
- **Configuration cache / build scans** are not enabled in CI.

## Why not `gradle/actions/setup-gradle`

The official action was evaluated for this workflow (issue #156) and not
selected:

1. Its Gradle User Home key strategy is fixed (`os | job | git-sha`) and
   deliberately does not hash dependency inputs, so it cannot satisfy the
   requirement that keys invalidate when the Gradle version or a dependency
   manifest changes.
2. Its `gradle-version` provisioning downloads the distribution without
   verifying `versions.env`'s pinned `GRADLE_SHA256`, which would weaken the
   digest check this workflow keeps on every run.
3. Its wrapper validation is vacuous here: no shipped project contains a
   wrapper JAR to validate.

`actions/cache` — the same maintained mechanism the action's open-source
("basic") provider wraps — gives this repository explicit, testable keys at the
same SHA-pinning discipline as every other action in the workflow. The
contract is enforced by `test/ci.test.mjs`
("Android jobs resolve, verify and cache the pinned Gradle").

## Recovering from a corrupt cache

A corrupt entry cannot pass the digest check: the provisioning step fails
closed with `sha256sum -c` (exit ≠ 0) instead of building with a bad
distribution. To recover:

```bash
# List entries for this repository
gh cache list -R neetigyacybersec-a11y/Open-Droid

# Delete the specific entry shown in the failed job's summary
gh cache delete "<key>" -R neetigyacybersec-a11y/Open-Droid

# Or clear everything (all jobs re-download once)
gh cache delete --all -R neetigyacybersec-a11y/Open-Droid
```

No workflow change is needed: the next run is a plain cache miss.

## Cold and warm runs

Both a cold cache (empty) and a warm cache (restored) must pass the same
`assembleDebug`, `testDebugUnitTest`, `lintDebug` and
`connectedDebugAndroidTest` tasks; the digest check and build steps are
identical either way. Each Android job also writes the resolved Gradle version,
the digest, and distribution/dependency cache hit-or-miss to its job summary
(stdout and `$GITHUB_STEP_SUMMARY`), so a run's cache state is visible without
opening logs.
