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
    "PASS=hunter2",
    "password usage: hunter2",
    "the password policy is hunter2",
    "密码规则：abc123",
    "令牌有效期15分钟：abc123",
    `datadog app key ${"0a1b2c3d4e".repeat(4)}`,
    "heroku key 3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
    "DB_PASS: hunter2",
    "pw: hunter2",
    "curl with Authorization: Bearer abcdefghijklmnopqrst",
    "clone https://abcdefghijklmnopqrst@git.example/x",
    "the token limit is 4096, the token is abc123",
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
    "the token limit is 4096",
    "max token count is 8192 per request",
    "JWT token lifetime is 3600 seconds",
    "the password policy: at least 12 characters",
    "sort_key is created_at",
    "render_pass is 2",
    "run with pass=true",
    "Authorization: header contains the tenant",
    "foreign_key: orders.customer_id",
    "令牌上限是 4096",
    "token 的有效期是 15 分钟",
    "验证码功能: 用 Redis 存",
    "the bug came with commit 235abe3d0c1f4b5a69788796a5b4c3d2e1f00112",
    "the test tenant is 3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
    "clone with ssh://git@github.com/x/y",
  ])
    assert.equal(hasSecret(text), false, text);
});
