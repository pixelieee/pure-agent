// Whether a text holds a secret (common/secret-text.ts). The keys are made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hasSecret } from "../dist/common/secret-text.js";

test("hasSecret: keys, passwords and card numbers", () => {
  for (const text of [
    "the password is hunter2",
    "The staging password is swordfish.",
    'the token is "abc def"',
    "password for staging: swordfish",
    "OPENAI_API_KEY=abc",
    "my api key: abc",
    "密码是 abc123",
    "密码：天王盖地虎",
    "ｐａｓｓｗｏｒｄ: x",
    `use ${"sk"}-abcdefghijklmnop1234`,
    `${"ghp"}_abcdefghijklmnopqrst`,
    "db at postgres://app:s3cret@db.local/shop",
    "deploy with a8f3k2m9x7q4w1e6r5t0",
    "card 4111 1111 1111 1111",
    `-----${"BEGIN"} RSA PRIVATE KEY-----`,
  ])
    assert.equal(hasSecret(text), true, text);
});

test("hasSecret: what people note down", () => {
  for (const text of [
    "the staging server is on port 4000",
    "The key thing: run the tests first",
    "passwords are kept in the vault, never in the repository",
    "the token is refreshed every hour by a cron job",
    "密码存在保险箱里",
    "answers in short sentences, please",
    "the release branch is release/2026-12, cut on 2026-12-20 at 10:30",
    "src/components/checkout/PaymentMethodSelector.tsx holds the form",
    'calls the test server "the pond"; see https://example.com/docs/getting-started-with-pure',
    "uses node 20.11 and pnpm@9.1.2",
  ])
    assert.equal(hasSecret(text), false, text);
});
