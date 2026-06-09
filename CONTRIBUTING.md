# Contributing to clawcall

Thanks for your interest in contributing. This document covers how to get the
project running locally, the test workflow, and PR norms.

---

## Getting started

**Prerequisites:** Node.js 20+, npm 10+.

```bash
git clone https://github.com/CODEANDTRUST/clawcall.git
cd clawcall
npm ci
```

## Running tests

```bash
npm test          # run the full test suite (vitest, 36 tests)
npm run test:watch  # watch mode during development
```

All 36 tests must pass before opening a PR. Tests run without any API keys or
external services.

## Building

```bash
npm run build     # TypeScript compile → dist/
npm run typecheck # type-check only, no emit
npm run lint      # ESLint (TypeScript strict rules)
```

## Development server

```bash
cp .env.example .env
# Edit .env — minimum for keyless dev:
#   PUBLIC_URL=http://localhost:3000
#   TWILIO_ACCOUNT_SID=ACtest
#   TWILIO_AUTH_TOKEN=test
#   OPENCLAW_GATEWAY_TOKEN=test
#   INBOUND_POLICY=all
#   STT_PROVIDER=null
#   TTS_PROVIDER=twilio-say
npm run dev       # tsx watch — hot reload on save
```

Set `SKIP_TWILIO_SIG=true` in `.env` to bypass Twilio signature verification
during local development (never in production).

---

## PR norms

- **Open an issue first** for any significant change (new feature, architectural
  change, new dependency). Bug fixes and documentation improvements can go
  straight to a PR.
- **Keep commits focused** — one logical change per commit.
- **Tests required** — new code paths need test coverage. Add tests in
  `src/tests/`.
- **No breaking env changes without a migration note** — if a new env variable
  is required, update `.env.example` and note the change in the PR description.
- **TypeScript strict mode** — the compiler is configured with `strict: true`,
  `noUnusedLocals`, `noUnusedParameters`, and `noImplicitReturns`. All type
  errors must be resolved before CI passes.
- **ESLint** — run `npm run lint` and fix any warnings before pushing.

---

## Code style

- TypeScript with strict mode; no `any` without a comment explaining why.
- Inline comments on every non-obvious block — explain *why*, not just *what*.
- Fastify for HTTP/WS — follow the existing plugin/handler pattern.
- Error messages should be exact (`err.message`, not generic strings).

---

## Reporting bugs

Use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.md) when filing
issues. Include your Node version, the exact error output, and the minimal
`.env` config that reproduces the issue (replace real API keys with placeholders).

---

*Built and maintained by [Code and Trust](https://www.codeandtrust.com/ai-implementation).*
