# Dependency vulnerability audit (issue 158)

The scheduled workflow `.github/workflows/dependency-audit.yml` runs weekly
(Monday 06:17 UTC) and on `workflow_dispatch`. It produces
`dependency-audit.json` (machine-readable) and `dependency-audit.md` (human
summary) as workflow artifacts and writes the Markdown summary to the job
summary.

## Surfaces

| Surface | How it is checked | Unavailable/unknown behavior |
| --- | --- | --- |
| npm (prod + dev) | `npm audit --json --package-lock-only --ignore-scripts` over `package-lock.json` | audit failure or unusable JSON => `unavailable` (never `pass`) |
| Gradle fixtures | resolves `releaseRuntimeClasspath` for each supported Android fixture (`examples/hello-compose`, `examples/packs-reference`, `examples/vuln-app`, `templates/compose-starter`) when `gradle` is available | missing tool, resolution failure, or no advisory scanner => `unavailable`/`unknown` (never `pass`) |
| Container/base image | base image inventory read from `Dockerfile` | deep image/layer vulnerability scan is explicitly out of scope in this workflow (no pinned trivy/grype/osv image scanner configured); reported as `unknown`, never `pass` |

## Status model

`pass`, `vulnerable`, `unknown`, and `unavailable` are distinct. Missing
advisory data or failed resolution is never reported as a clean pass.

The scheduled job runs with `--strict` and fails on **new unwaived
high/critical findings** or waiver-file errors. `unknown`/`unavailable`
surfaces are reported loudly in the summary/artifacts.

## Waivers

Accepted risks live in `.github/dependency-audit-waivers.json`:

```json
{
  "waivers": [
    {
      "id": "AUDIT-2026-001",
      "package": "pkg",
      "advisory": "https://example.test/GHSA-...",
      "ecosystem": "npm",
      "owner": "team-or-person",
      "rationale": "why the risk is accepted",
      "expires": "2026-12-31T00:00:00Z"
    }
  ]
}
```

Each waiver requires `id`, `package`, `owner`, `rationale`, and `expires`.
Expired waivers do not suppress findings. Waivers should be time-bounded and
reviewed before expiry.

## PR vs scheduled

The PR dependency-diff check (`scripts/dependency-review.mjs` / CI
`dependency-review` job) remains focused on changed dependencies and does not
run a full network audit on every PR. The scheduled audit is the full baseline
scan.