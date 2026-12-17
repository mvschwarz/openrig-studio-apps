// The settings writer changes only its own field's text: every other byte of studio.json stays exactly as another writer saved it,
// including numbers JavaScript can't hold exactly and the file's own spacing.
import test from "node:test";
import assert from "node:assert/strict";
import { setField } from "../lib/project-secrets-config.mjs";

const SRC =
  '{\n  "apps": ["home"],\n  "big": 12345678901234567890,\n  "ratio": 2.50,\n  "keep":{"a":1}\n}\n';

test("set: replaces only the field's value; everything else is byte-identical", () => {
  const withField = setField(SRC, "projectSecrets", { references: [] });
  assert.equal(
    withField,
    '{\n  "apps": ["home"],\n  "big": 12345678901234567890,\n  "ratio": 2.50,\n  "keep":{"a":1},\n  "projectSecrets": {\n    "references": []\n  }\n}\n',
  );
  const changed = setField(withField, "projectSecrets", { references: [{ name: "A" }] });
  assert.ok(
    changed.startsWith('{\n  "apps": ["home"],\n  "big": 12345678901234567890,\n  "ratio": 2.50,'),
  );
  assert.deepEqual(JSON.parse(changed).projectSecrets, { references: [{ name: "A" }] });
  assert.equal(
    setField(changed, "projectSecrets", null),
    SRC,
    "removing it gives back the original bytes",
  );
});

test("remove: first, middle, last and only member, and every duplicate (JSON.parse reads the last)", () => {
  assert.deepEqual(JSON.parse(setField('{"a":1,"b":2,"c":3}', "a", null)), { b: 2, c: 3 });
  assert.deepEqual(JSON.parse(setField('{"a":1,"b":2,"c":3}', "b", null)), { a: 1, c: 3 });
  assert.deepEqual(JSON.parse(setField('{"a":1,"b":2,"c":3}', "c", null)), { a: 1, b: 2 });
  assert.deepEqual(JSON.parse(setField('{"a":1}', "a", null)), {});
  assert.deepEqual(JSON.parse(setField('{"a":1,"b":2,"a":3}', "a", null)), { b: 2 });
  assert.equal(setField('{"a":1}', "z", null), '{"a":1}', "absent: unchanged");
});

test("set: into an empty object, past strings holding braces and quotes, and the last duplicate", () => {
  assert.deepEqual(JSON.parse(setField("{}", "setup", { x: true })), { setup: { x: true } });
  const tricky = '{"s":"a } \\" , {","n":[1,{"k":"]"}],"setup":null}';
  const out = setField(tricky, "setup", { done: 1 });
  assert.deepEqual(JSON.parse(out), { s: 'a } " , {', n: [1, { k: "]" }], setup: { done: 1 } });
  assert.deepEqual(JSON.parse(setField('{"a":1,"a":2}', "a", 9)), { a: 9 });
});

test("remove: a field that occurs twice, with other members after it, leaves every other member intact", () => {
  const src =
    '{"projectSecrets":{"a":1},"projectSecrets":null,"appsRoot":"/srv/studio/apps","apps":["hello"]}';
  const out = setField(src, "projectSecrets", null);
  assert.deepEqual(JSON.parse(out), { appsRoot: "/srv/studio/apps", apps: ["hello"] });
});

test("generated files: set and remove keep every other member, whatever duplicates and order", () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  const keys = ["projectSecrets", "apps", "appsRoot", "keep", "setup"];
  const value = () => [1, "s,}{", null, [1, { k: "]" }], { x: '"q"' }, true, 2.5][rnd(7)];
  for (let n = 0; n < 3000; n++) {
    const members = Array.from({ length: 1 + rnd(7) }, () => [keys[rnd(keys.length)], value()]);
    const ws = [" ", "\n  ", ""][rnd(3)];
    const src = `{${ws}${members.map(([k, v]) => `${JSON.stringify(k)}:${ws}${JSON.stringify(v)}`).join(`,${ws}`)}${ws}}`;
    const data = JSON.parse(src);
    for (const v of [null, { references: [] }]) {
      const want = { ...data };
      if (v === null) delete want.projectSecrets;
      else want.projectSecrets = v;
      assert.deepEqual(JSON.parse(setField(src, "projectSecrets", v)), want, src);
    }
  }
});
