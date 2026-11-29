// ISSUE-19: root license metadata must agree across LICENSE, README, and
// package metadata. Fails when a future edit reintroduces a conflicting identifier.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "..");
const read = (name) => readFileSync(resolve(REPO, name), "utf8");
const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const readme = read("README.md");
const license = read("LICENSE");

const GPL = /^GPL-3\.0-(only|or-later)$/;

test("root LICENSE is GPL-3.0", () => {
  assert.match(license, /GNU GENERAL PUBLIC LICENSE/);
  assert.match(license, /Version 3, 29 June 2007/);
});

test("package metadata matches the root LICENSE", () => {
  assert.match(pkg.license, GPL, `package.json license must be GPL-3.0, got ${pkg.license}`);
  assert.equal(lock.packages[""].license, pkg.license, "package-lock root license must match package.json");
});

test("README badge and License section agree with LICENSE", () => {
  assert.match(
    readme,
    /\[!\[License:[^\]]*\]\(https:\/\/img\.shields\.io\/badge\/License-GPL[^)]*\)\]\(LICENSE\)/,
    "README must carry a GPL badge linking LICENSE",
  );
  assert.doesNotMatch(readme, /License-MIT/, "README must not carry an MIT badge");
  const section = readme.slice(readme.indexOf("## License"));
  assert.match(section, /GPL/, "README License section must state GPL");
  assert.doesNotMatch(section, /\bMIT\b/, "README License section must not claim MIT");
});

test("third-party upstream notices remain intact", () => {
  const third = read("THIRD-PARTY.md");
  assert.match(third, /retains its original license/i, "borrowed-content notice must stay");
});
