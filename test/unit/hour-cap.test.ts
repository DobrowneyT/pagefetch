import test from "node:test"
import assert from "node:assert/strict"
import { hourCapFor, loadConfig } from "../../src/config.js"
import { Limiter } from "../../src/limiter.js"
import type { Store } from "../../src/store.js"

// PAGEFETCH_DOMAIN_HOUR_CAP replaces the hourly cap for named domains. It is
// config, never a request parameter, and it changes only the count: spacing,
// benching and disabling are untouched.

function config(env: Record<string, string> = {}) {
  return loadConfig({ PAGEFETCH_TOKEN: "0123456789abcdef0123", ...env } as NodeJS.ProcessEnv)
}

/** Just enough of the store for `acquire`, without SQLite. */
class FakeStore {
  private readonly times: number[] = []
  prune(): void {}
  countRequestsSince(_host: string, since: number): number {
    return this.times.filter((t) => t >= since).length
  }
  oldestRequestSince(_host: string, since: number): number | null {
    return this.times.find((t) => t >= since) ?? null
  }
  lastScheduledMs(): number {
    return this.times.at(-1) ?? 0
  }
  recordRequestAt(_host: string, at: number): void {
    this.times.push(at)
  }
}

function granted(env: Record<string, string>, host: string, attempts: number): number {
  const limiter = new Limiter(
    config({ PAGEFETCH_MIN_DOMAIN_INTERVAL_SECONDS: "0.001", ...env }),
    new FakeStore() as unknown as Store,
  )
  let ok = 0
  for (let i = 0; i < attempts; i += 1) if (limiter.acquire(host).allowed) ok += 1
  return ok
}

test("with no override every domain gets the default cap", () => {
  assert.equal(hourCapFor(config(), "www.amazon.ca"), 20)
  assert.equal(granted({}, "www.amazon.ca", 50), 20)
})

test("an override covers the domain and its subdomains, and nothing else", () => {
  const c = config({ PAGEFETCH_DOMAIN_HOUR_CAP: "amazon.ca=120" })
  assert.equal(hourCapFor(c, "amazon.ca"), 120)
  assert.equal(hourCapFor(c, "www.amazon.ca"), 120)
  assert.equal(hourCapFor(c, "WWW.Amazon.CA"), 120)
  assert.equal(hourCapFor(c, "notamazon.ca"), 20)
  assert.equal(hourCapFor(c, "amazon.com"), 20)
})

test("the most specific key wins", () => {
  const c = config({ PAGEFETCH_DOMAIN_HOUR_CAP: "amazon.ca=120, smile.amazon.ca=5" })
  assert.equal(hourCapFor(c, "smile.amazon.ca"), 5)
  assert.equal(hourCapFor(c, "www.amazon.ca"), 120)
})

test("the limiter grants exactly the overridden cap, and refuses the rest with retry_after", () => {
  const env = { PAGEFETCH_DOMAIN_HOUR_CAP: "amazon.ca=60" }
  assert.equal(granted(env, "www.amazon.ca", 100), 60)

  const limiter = new Limiter(config(env), new FakeStore() as unknown as Store)
  for (let i = 0; i < 60; i += 1) limiter.acquire("www.amazon.ca")
  const refused = limiter.acquire("www.amazon.ca")
  assert.equal(refused.allowed, false)
  if (!refused.allowed) {
    assert.equal(refused.code, "rate_limited")
    assert.match(refused.detail, /60 requests/)
    assert.ok(refused.retryAfter > 0)
  }
})

test("an override can also lower a cap", () => {
  assert.equal(granted({ PAGEFETCH_DOMAIN_HOUR_CAP: "fragile.example=3" }, "fragile.example", 10), 3)
})

test("a malformed entry refuses to start rather than guessing", () => {
  for (const bad of ["amazon.ca", "amazon.ca=0", "amazon.ca=-5", "amazon.ca=lots", "amazon.ca=1.5", "=10"]) {
    assert.throws(() => config({ PAGEFETCH_DOMAIN_HOUR_CAP: bad }), /PAGEFETCH_DOMAIN_HOUR_CAP/, bad)
  }
})
