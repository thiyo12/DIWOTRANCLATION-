# SECURITY_AUDIT.md — Reusable AI-Assisted Application Security Audit

**Version:** 2.0 · **Updated:** 2026-11-20  
**Applies to:** Any web app, API, mobile backend, SaaS, admin portal, e-commerce, booking platform, or AI/vibe-coded application.  
**Role for AI coder:** Senior application security engineer, threat modeler, secure code reviewer and DevSecOps engineer.  
**Audit lifecycle:** Gate A — Before first launch or major release; Gate B — Before real payment activation; Gate C — After launch and continuously.  
**Reference standards:** [OWASP ASVS 5.0](https://github.com/OWASP/ASVS), [OWASP Web Security Testing Guide](https://owasp.org/www-project-web-security-testing-guide/), [OWASP API Security Top 10](https://owasp.org/API-Security/), [CWE](https://cwe.mitre.org/), vendor documentation. Check the latest versions before each audit.

> **Mandatory:** This document is a test plan, not a security certificate. Never declare an app secure based only on passing unit tests, dependency scans, or a source review. Mark untested checks as **NOT TESTED**.

## 0. Instructions to the AI coder — run this audit

1. **Read the existing code, architecture, environment examples, migrations, hosting config, and previous reports first.** Detect the actual stack and features. Do not assume every app uses Supabase or Stripe.
2. **Start read-only.** Inventory endpoints, auth boundaries, assets, secrets locations (names only), privileged actions, data flows, dependencies, external integrations and deployment environments.
3. **Threat model.** Identify what a signed-out visitor, ordinary user, malicious user, compromised user, staff member, attacker controlling input, and compromised integration could attempt. Evaluate impact and realistic exploit preconditions.
4. **Produce an initial findings report before making changes.** Cite exact file paths/functions/lines or sanitized runtime evidence. Distinguish **confirmed**, **suspected**, **not tested**, and **not applicable**.
5. **Run active tests ONLY against authorized local/staging environments with synthetic users and data.** For production, use read-only/low-impact configuration checks only when explicitly authorized. Do not conduct brute force, load, destructive testing or data extraction on production.
6. **Fix only with owner approval.** Prefer small changes with tests; don't rewrite functional code, invent successful checks, silently weaken controls, or reset databases.
7. **Retest changes** with negative authorization tests, integration tests, lint, type checks, build, and relevant functional regression tests.
8. **Separate environments:** local and staging must not use production data, credentials, webhooks, emails, storage buckets or deploy hooks. Secrets belong in secure env/secret managers, never Git or reports.
9. **Deployment gate:** take/verifiably restore backups, plan backward-compatible migrations, define rollback, review changes, and obtain explicit production approval. No automatic push/merge/deploy.
10. **End with a release decision**: `READY FOR REVIEW`, `NOT READY`, or `UNVERIFIED — MORE TESTING REQUIRED`; list residual risk and owner actions. No guarantee of absolute security.

### Required scope record (fill in at every project)

| Field | Value |
|---|---|
| Project / repository | TODO |
| Commit SHA / audit date | TODO |
| Stack / framework versions | TODO |
| Production domain (do not test actively without approval) | TODO |
| Local / staging endpoints | TODO |
| Database / auth provider | TODO |
| Hosting / CI/CD | TODO |
| Payments / email / third parties | TODO |
| Data classes (PII, financial, health, child data, etc.) | TODO |
| Authorized testing scope / prohibited actions | TODO |
| Synthetic test identities, roles and sample records | TODO (no secrets) |
| Applicable privacy/legal regimes / counsel review | TODO |

**Checkbox result semantics:** `[x]` means independently **verified** with evidence, `[ ]` means pending, `N/A` means not applicable with explanation. Never tick solely because a feature appears in code.

## 1. Immediate critical risk checks

- [ ] No passwords, API secrets, signing keys, database dumps, customer data, `.env` files or private keys exposed in Git history, container images, static assets, client JavaScript, logs, AI prompts or deploy output.
- [ ] Public users cannot access admin pages **or admin APIs/server actions**; every privileged action verifies role and session server-side.
- [ ] All personal records are protected against cross-user access, including IDs, tokens, API routes, realtime subscriptions, object storage and exports.
- [ ] Database grants, RLS, privileged functions and backend authorization prevent unauthorized reads and writes.
- [ ] Payments cannot be spoofed by client price edits, success URLs, replayed events, failed payments or duplicate webhooks.
- [ ] Rate limits and abuse protections cover login, OTP, resets, invite, booking, contact, uploads, admin and checkout endpoints.
- [ ] Backups exist, are access-controlled, and **restore has been tested**; deployment and schema rollback are documented.
- [ ] HTTPS and session protection are enforced; known critical/high dependency vulnerabilities are investigated.
- [ ] No debug endpoints, public admin panels, default credentials, unauthenticated monitoring dashboards or exposed databases.

## 2. Identity, authentication, MFA, sessions and cookies

- [ ] Map every login, signup, invite, password-reset, verification, logout, session refresh and account deletion path.
- [ ] Tests confirm signed-out users cannot access privileged routes or perform mutations by calling APIs directly.
- [ ] Tests confirm low-privileged users cannot become admins by altering profile data, JWT claims, request fields or UI state.
- [ ] Privileged users have strong MFA (prefer phishing-resistant where supported); recovery and enrollment cannot bypass MFA.
- [ ] Authentication errors do not enumerate accounts; login/reset/OTP resend abuse is controlled without enabling denial of service.
- [ ] Tokens have suitable entropy, expiration, audience, issuer, rotation, invalidation and safe handling; no token in URL/logs unless unavoidable and controlled.
- [ ] Session fixation, replay, logout, idle/absolute expiry, revoked-user and changed-role behavior tested in staging.
- [ ] Cookies use appropriate Secure, HttpOnly and SameSite settings **for the supported auth architecture**; do not flip HttpOnly blindly when an SDK requires browser access. Test MFA, refresh and logout end to end.
- [ ] Browser-accessible tokens are assessed for XSS exposure and minimized; CSRF prevention exists for cookie-authenticated state changes.
- [ ] Sensitive responses set appropriate `Cache-Control: no-store`; proxies/CDNs cannot cache private account pages.
- [ ] Admin accounts, invitations and support impersonation are least privilege and auditable; no privilege-creating database defaults.

## 3. Authorization, isolation and IDOR/BOLA

- [ ] Inventory *all* object identifiers: bookings, students, orders, invoices, files, messages, subscriptions, API resources.
- [ ] With two synthetic accounts A/B, verify A cannot read, edit, delete, cancel or export B's objects by changing IDs, references, emails, query parameters, request bodies or URL paths.
- [ ] Verify organization/tenant boundaries and staff scope (instructor vs admin vs owner) on every HTTP method and server action.
- [ ] Verify child resources inherit ownership checks (attachments, history, line items, credits, receipt downloads, search results).
- [ ] Verify bulk operations, filtering, pagination, websocket/realtime events and cached results do not cross boundaries.
- [ ] Verify authorization is enforced in the backend/database, not only in frontend buttons, Next.js proxy/middleware, or route visibility.
- [ ] Verify management links are random, scoped, single-purpose, expiring, revocable, safely transmitted and cannot be reused across accounts.
- [ ] Audit elevated service-role operations for accidental authorization bypass even if underlying database RLS is enabled.

## 4. DATABASE / SUPABASE — ROW LEVEL SECURITY (RLS) **MANDATORY**

**Goal:** Prove who can read or change each row with the real database roles and grants; **RLS enabled alone is not a pass**. For every exposed table, effective **GRANTS + RLS POLICIES + role/session context** must be reviewed and tested. Supabase's server-side service role bypasses RLS, so public/server APIs still need explicit user authorization.

### 4A. Inventory all objects (not just `public` tables)

- [ ] Enumerate all exposed schemas; tables, views, materialized views, partitions, foreign tables, storage buckets, RPC functions and realtime publications.
- [ ] Inventory **every** table that stores PII, bookings, orders, payments, package credits, staff roles, OTPs, tokens, audit logs and settings.
- [ ] Confirm RLS is enabled for each table where untrusted roles could access rows; note exceptions with explicit justification.
- [ ] Review *effective* schema/table/sequence grants to `anon`, `authenticated`, `PUBLIC`, user-defined roles and any role able to bypass RLS. Revoke unnecessary privileges; policies do not replace grants.
- [ ] Review default privileges for **future tables/functions** and new migrations; ensure auto-created objects do not become exposed.
- [ ] Review views (especially invoker/definer semantics), storage object policies, realtime subscriptions and RPC exposure; table RLS alone does not secure every pathway.
- [ ] Run the Supabase Security Advisor and record findings; review database linter warnings and actual remote deployment configuration separately.

### 4B. Verify *each* policy, each operation

- [ ] For each table, document policies for `SELECT`, `INSERT`, `UPDATE`, and `DELETE` (including `TO` role, `USING`, `WITH CHECK` and combination of permissive/restrictive policies).
- [ ] Ensure unauthenticated `anon` users can only access explicitly public data, never private student records, tokens, payments, or admin profiles.
- [ ] Ensure authenticated users may see/change **only their own** records or properly authorized tenant/team records. `auth.uid()` being null must not accidentally widen access.
- [ ] Ensure `INSERT WITH CHECK` prevents setting another owner's `user_id`, `tenant_id`, role, price, payment status or audit fields.
- [ ] Ensure `UPDATE USING` and `WITH CHECK` protect both the existing row and its new values; prevent users from changing owner IDs or promoting roles.
- [ ] Ensure `DELETE` is denied for records requiring retention and that authorized deletion cannot affect other users.
- [ ] Review `FOR ALL` policies and multiple permissive policies for accidental OR-based broad access; test all applicable roles.
- [ ] Ensure foreign-key relationships and custom functions do not allow cross-tenant references, role elevation or unauthorized changes.
- [ ] Verify privileged data uses server-controlled authorization where users are guest/OTP based and cannot be represented safely by `auth.uid()`.

### 4C. Privileged functions and secret keys

- [ ] Inventory every `SECURITY DEFINER` function: owner, `search_path`, fully qualified objects, `EXECUTE` grants, SQL safety and input authorization. Revoke `PUBLIC` execute where inappropriate.
- [ ] Verify all functions callable via PostgREST/RPC reject anonymous or incorrectly scoped callers and validate object ownership.
- [ ] Verify function ownership or `BYPASSRLS` privileges do not bypass intended checks; review privileged triggers and background jobs too.
- [ ] Verify Supabase service-role/secret keys **never** ship to the browser or frontend env variables, `NEXT_PUBLIC_*`, app bundles, client storage, shared docs or logs.
- [ ] For service-role APIs, verify server-side authentication, tenant scope, price/role validation and audit logging **before** privileged DB operations.
- [ ] Confirm connection strings, database credentials and backups are not publicly accessible; secrets are appropriately scoped and rotated when compromised.

### 4D. REQUIRED staging RLS matrix and negative tests

For **each relevant table**, record at least:

| Role / identity | SELECT own | SELECT others | INSERT own | INSERT for others | UPDATE own | UPDATE others | DELETE | Expected / actual |
|---|---|---|---|---|---|---|---|---|
| Anonymous | TODO | DENY | TODO | DENY | DENY | DENY | DENY | TODO |
| Authenticated student A | ALLOW only if designed | DENY | ALLOW only if designed | DENY | Restricted | DENY | Restricted | TODO |
| Authenticated student B | ALLOW only if designed | DENY | ALLOW only if designed | DENY | Restricted | DENY | Restricted | TODO |
| Instructor / staff | Role-scoped | Role-scoped | Role-scoped | DENY outside scope | Role-scoped | DENY outside scope | Restricted | TODO |
| Admin / owner | Authorized scope only | Authorized scope only | Authorized scope only | Authorized scope only | Authorized scope only | Authorized scope only | Policy-dependent | TODO |

For guest-booking apps, student access may be **server-side OTP-token mediated** instead of direct Supabase `authenticated`. Record that design explicitly. A typical guest-booking table may appropriately deny *all* direct anon/authenticated table access and permit only properly authorized backend operations.

- [ ] Run authorized tests with **real anon and authenticated client roles**, not only SQL editor/service-role queries; elevated SQL editor queries can give false confidence.
- [ ] Create two synthetic identities and records. Verify cross-user `SELECT`, `UPDATE`, `DELETE`, links, joins and batch operations are denied.
- [ ] Verify RLS for insert/owner spoofing, profile-role escalation, foreign-key cross-reference and updates changing ownership.
- [ ] Verify sensitive columns aren't leaked by broad `SELECT` policies or API projections; use views, column privileges or server-side APIs when needed.
- [ ] Verify direct PostgREST requests, RPC invocation, storage, realtime and edge functions don't bypass row restrictions.
- [ ] Run migration/test SQL under local or staging roles; do not run destructive tests on production. Record exact commands and sanitized outcomes.
- [ ] Recheck RLS/grants **after every schema migration** and new feature, including tables added by AI code generators.

#### Read-only database inventory examples (authorized environments only)

```sql
-- Which non-system tables have RLS enabled?
select schemaname, tablename, rowsecurity, forcerowsecurity
from pg_tables
where schemaname not in ('pg_catalog', 'information_schema')
order by schemaname, tablename;

-- What policies exist? Presence alone is not proof of correct authorization.
select schemaname, tablename, policyname, permissive, roles,
       cmd, qual, with_check
from pg_policies
order by schemaname, tablename, policyname;

-- Which PUBLIC schema tables have grants for client roles?
select table_schema, table_name, grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and grantee in ('anon', 'authenticated', 'PUBLIC')
order by table_name, grantee, privilege_type;

-- Review function-level EXECUTE grants and definitions separately,
-- including SECURITY DEFINER behavior and default privileges.
```

**Interpretation warning:** `pg_tables` excludes some object types and schema/query visibility depends on permissions; supplement with catalog inspection, effective-grant review, schema/API exposure inventory, Supabase Security Advisor and actual role-based negative tests. Query only authorized environments.

## 5. API, validation, injection, upload and frontend protections

- [ ] Inventory REST, GraphQL, websocket, server actions, jobs, third-party webhooks and hidden/debug routes.
- [ ] Use allowlisted schemas and server validation; reject unknown privileged fields, malformed IDs, excessive body sizes and unexpected content types.
- [ ] Verify SQL is parameterized; test harmless staging-only payloads for injection, unsafe dynamic SQL and dangerous RPC arguments.
- [ ] Verify output encoding and HTML sanitization against reflected/stored XSS; review Markdown, rich text, staff notes, email templates, user uploads and JSON serialization.
- [ ] Check SSRF controls for user-supplied URLs, link previews, callbacks and fetchers; block metadata/internal networks and re-check redirects.
- [ ] Review path traversal, unsafe file names, archive extraction, open redirects, unsafe deserialization and prototype pollution.
- [ ] Ensure upload types, size limits, storage ACLs, malware scanning where appropriate, signed URL lifetimes and content-type handling are secure.
- [ ] Check CSRF, CORS allowlist, origin validation and cookies; do not trust spoofable request headers for privileged actions.
- [ ] Apply endpoint-specific rate limiting, abuse controls, resource quotas and safe error handling. Check distributed/multi-instance behavior.
- [ ] Verify security headers: CSP (scripts/styles/connect/frame), HSTS, no-sniff, referrer policy, framing protections, Permissions Policy. Test all changes for compatibility.
- [ ] Check cache keys, redirects, proxy headers, host-header validation, SSR data and client hydration for leaks.

## 6. Payment, commerce, subscriptions and webhooks (if applicable)

- [ ] All prices, quantities, tax rules, discounts and entitlement grants computed/validated server-side against trusted catalog/order state.
- [ ] Payment success verified server-side with provider API or signed webhooks; never trust redirect query params or client `paid=true`.
- [ ] Verify webhook signature using raw request body, correct endpoint secret and provider-prescribed tolerance; reject invalid payloads.
- [ ] Webhook processing idempotent; duplicate, delayed, expired, failed, refunded, disputed and out-of-order events cannot double-fulfill orders.
- [ ] Ensure transaction and entitlement updates are atomic or compensating, with auditable status transitions.
- [ ] Prevent checkout-session reuse, cross-customer order changes, abandoned checkout inventory locks and negative/duplicate credits.
- [ ] Refunds and manual/cheque payments require authorized staff and audit trails; pending does not mean cleared.
- [ ] Distinguish sandbox vs live credentials, webhook destinations, tax config and dashboards; block accidental mixed-mode configurations.
- [ ] Use hosted payment flows where suitable; do not store raw card details, CVV or unnecessarily sensitive payment information.
- [ ] Identify payment processor responsibility boundaries and document applicable PCI DSS validation obligations; using hosted checkout reduces scope but does not automatically eliminate merchant obligations.
- [ ] Test real-mode cutover separately from sandbox using a controlled owner-approved transaction and refund, with reconciliation and alert verification.

## 7. Booking, OTP, packages and concurrency (if applicable)

- [ ] All booking/reschedule/cancel paths use identical server-side availability logic and atomic database conflict enforcement.
- [ ] Two near-simultaneous requests cannot reserve overlapping instructor/resource periods; test race conditions with synthetic slots.
- [ ] Duration shown to user and resource-occupied duration are modeled distinctly; no conflict after time-zone/DST transitions.
- [ ] Pending payments, checkout expiry, reschedule, failed transaction, blocked dates, instructor breaks and cancellations release/hold slots correctly.
- [ ] Guest booking data is inaccessible without valid scoped OTP session/token; two synthetic students cannot cross-access history, add-ons or credits.
- [ ] OTP generation, TTL, replay defense, send/attempt limits, account enumeration protection and recovery/expiry verified.
- [ ] Package credits cannot be double-spent, forged, copied across accounts, reused after cancellation/completion or acquired without payment.
- [ ] Partial completion, multiple packages, add-ons, six-month windows and cancellation rules validated at API/database level.
- [ ] Notifications cannot leak other customers' PII or be sent to unverified addresses without appropriate controls.

## 8. Privacy, retention, logs, observability and backups

- [ ] Data classification and minimum necessary collection documented, especially government IDs, birth dates, children, health data and payment metadata.
- [ ] Privacy notice accurately matches actual collection, processors, cross-border transfers, use, consent and retention behavior; obtain jurisdiction-specific legal review.
- [ ] Sensitive fields encrypted appropriately in transit and storage; only required roles can read/decrypt; no secrets/PII in exceptions, telemetry or analytics.
- [ ] Retention periods, scheduled deletion/anonymization and lawful holds documented **and actually exercised** using synthetic data.
- [ ] Backup retention, access, encryption, restore drills and eventual aging-out of deleted data verified.
- [ ] Audit logs include admin actions, role changes, data exports, record changes, payments and configuration changes without leaking sensitive values.
- [ ] Monitoring detects unusual failed login/OTP rates, suspicious privileged changes, booking spikes, webhook errors, failing jobs and resource exhaustion.
- [ ] Incident response plan identifies who can revoke access, rotate compromised keys, restore service, preserve evidence and notify affected parties as legally required.

## 9. Dependencies, CI/CD, secrets, supply chain and AI-generated code

- [ ] Run appropriate package audits and SAST (e.g., npm audit, CodeQL or Semgrep); triage findings manually, not merely count them.
- [ ] Confirm patched supported framework, runtime, Docker base images, database extensions and third-party SDK versions.
- [ ] Scan repository and **Git history** for secrets and PII; rotate anything previously leaked. Don't paste findings containing raw secrets into reports.
- [ ] Verify lockfile integrity and use reproducible installs; review package install scripts, abandoned packages and suspicious dependencies.
- [ ] Review AI-generated code for fake validations, insecure defaults, excessive privileges, invented dependencies and dead/duplicate authorization paths.
- [ ] Enforce branch protection, reviews, least-privilege CI tokens, environment protection, signed/traceable releases where appropriate.
- [ ] Protect deployment hooks and CI secrets; distinguish staging and production pipelines, branches, accounts, domains and cloud resources.
- [ ] No auto-push, merge, schema reset, secret rotation or production release without explicit owner approval.
- [ ] Check database migration identifiers, order, re-runnability, compatibility, backfills, rollback and confirmed applied state. Never rewrite applied migration history casually.

## 10. Hosting, infrastructure, networks, email and cloud

- [ ] Inventory exposed ports/services, SSH, admin dashboards, databases, object storage, DNS, CDN and managed providers.
- [ ] Enforce strong admin credentials/MFA, SSH key access, restricted root login, firewall/network segmentation and least-privilege provider permissions.
- [ ] Check OS/container security updates, Docker daemon access, non-root runtime, capability restrictions, secrets handling, resource limits and filesystem mounts.
- [ ] HTTPS/TLS valid and maintained; security headers work through reverse proxy; trusted proxy/IP parsing and redirect rules verified.
- [ ] Admin panels (e.g., Dokploy) and metrics/logging services not publicly usable without authorization; deploy hooks protected.
- [ ] Separate local/staging/prod databases, auth providers, storage, email recipients, webhook endpoints and secrets. Protect staging access; robots/noindex **is not authentication**.
- [ ] Check DNS and sender authentication (SPF, DKIM, DMARC), email account takeover protections, signed reset links, safe recipient rules.
- [ ] Backups tested for restore and disaster recovery; ensure critical systems can recover without reusing compromised secrets.

## 11. Mobile apps, integrations, AI/LLM agents (use when applicable)

- [ ] Mobile: secure token storage, deep-link validation, app transport security, no production keys embedded, API checks independent of app UI.
- [ ] OAuth/integrations: minimum scopes, authorization code + PKCE where applicable, state/nonce checks, verified redirect URLs, token revocation and tenant isolation.
- [ ] AI features: prompt injection cannot cause unauthorized data/tool access; untrusted text never becomes system authority; agents require approvals for money, deletion, secrets and external changes.
- [ ] AI retrieval/embeddings: tenant isolation, prompt/response PII controls, no secret exfiltration in tools or logs, poisoned document handling, output validation.
- [ ] Background automations: scoped tokens, job authentication, idempotency, retry control, schedule ownership and execution audit trails.

## 12. Safe testing runbook and sample commands

**Before running commands:** verify you're in the correct repository and on an authorized local/staging environment. Do not silently target production. Some commands differ by project.

```bash
# Inspection only (no secrets in output):
git status --short
git branch --show-current

# Use actual scripts provided by the current project's package.json:
npm run lint
npx tsc --noEmit
npm run build

# If configured, run the project's security tests:
npm run test:security

# Dependency audit (triage results; does not itself fix packages):
npm audit --omit=dev

# If the project supplies a migration-version checker:
npm run db:migrations:check
```

**Staging-only manual and integration test identities:** anonymous visitor; student A; student B; instructor; admin; revoked/expired admin; synthetic test payment customer. Validate both allowed and forbidden actions. Keep records, IDs, email addresses and tokens synthetic. For Stripe, use provider-issued test fixtures and a staging-specific webhook signing secret.

**Production checks:** Restrict to approved passive checks (deployment commit, security headers, configuration dashboards, certificate status, backup status, permission inventories). Active scanning or attacks against any publicly reachable endpoint require separate explicit authorization, a maintenance plan and rollback protections—even if current records are dummy data.

## 13. Evidence and findings template

For **every** tested control, record:

| ID | Domain/control | Status (PASS/FAIL/NOT TESTED/N/A) | Environment | Evidence (sanitized) | Owner/next step |
|---|---|---|---|---|---|
| SEC-001 | Example: RLS cross-user SELECT | NOT TESTED | staging | Waiting for two synthetic users | TODO |

For **every vulnerability** report:

```text
Finding ID:
Title:
Severity: Critical / High / Medium / Low / Informational
Confidence: Confirmed / Suspected / Not Verified
Affected components and exact code locations:
Attack preconditions / affected roles:
What was safely tested:
Sanitized evidence / observed actual outcome:
Expected secure behavior:
Potential impact (confidentiality, integrity, availability, fraud):
Root cause:
Minimal recommended fix:
Regression tests (positive AND negative):
Database migration or deployment implications:
Status: Open / Fixed locally / Retested in staging / Accepted risk / Blocked
Owner and review date:
```

**Severity guide:** Critical = broad unauthorized data access, account takeover or major financial manipulation with easy exploitation; High = significant data exposure/authorization/payment vulnerability; Medium = meaningful but conditional or limited security weakness; Low = defense-in-depth or restricted exploitability; Informational = useful hardening. Assign severity using specific evidence and context, not the mere presence of a code pattern.

## 14. Release gate — cannot check blindly

- [ ] Threat model and endpoint inventory completed for the audited commit.
- [ ] All critical/high issues remediated and retested, or an explicitly documented exception/risk acceptance process exists.
- [ ] No unresolved cross-account access, admin bypass, payment forgery, RLS exposure or booking race in in-scope features.
- [ ] Key negative authorization, RLS, MFA/OTP, webhook and concurrency tests completed in staging (when relevant).
- [ ] Production environment permissions, Auth, RLS/grants, backups, admin access and secret storage reviewed by authorized owner/operator.
- [ ] No real PII in test fixtures, Git, CI logs or external scanners; synthetic test email and payment modes isolated.
- [ ] Migration history verified and all schema changes validated on disposable/staging DB; production backups and rollback/restore steps established.
- [ ] Code checks and a production build pass for the actual release commit.
- [ ] Deployment requires explicit approval, monitored rollout and post-deploy smoke checks; no automatic switch to live payment mode.
- [ ] Findings register and documentation updated with actual evidence and test gaps.

**Release decision:** `[ ] READY FOR REVIEW  [ ] NOT READY  [ ] UNVERIFIED — MORE TESTING REQUIRED`  
**Auditor/date/commit:** TODO  
**Unverified critical dependencies:** TODO  
**Approved next action (no automatic execution):** TODO

---


---

# 15. Three-stage security program — mandatory for all applicable apps

This file is intentionally **one portable checklist**. Run the general controls above at every audit, then complete the applicable stage below. `PASS` requires recorded evidence from the exact version and environment tested. `NOT TESTED` is not a pass. A feature marked `N/A` must include a reason.

## GATE A — Pre-launch / before a major feature release

**When:** Before a new app goes public, before a major booking/auth/database change, before migrations that affect existing data, and before onboarding real customers.

### A1. Inventory and architecture
- [ ] Record exact Git commit, deployed version, environment, domain, supported app versions and third-party dependencies.
- [ ] Map assets and actors: public visitor, student/customer, staff, administrator, support, external provider, background jobs and AI agents.
- [ ] Identify all sensitive data classes and every location where they appear (database, object storage, logs, backups, email, analytics, exports).
- [ ] Draw trust boundaries for browser → server → database → auth → payments → emails → deployment.
- [ ] Identify high-impact workflows and a threat model: data exfiltration, admin takeover, payment fraud, package-credit abuse, service disruption and malicious deployment.

### A2. Verify protections, not just their presence
- [ ] Execute two-user and role-based **negative tests** on staging: denied read/update/delete/export and denied admin access.
- [ ] Execute RLS/grants tests for every sensitive exposed table/view/RPC, including `anon`, `authenticated`, own user, other user and privileged service callers as applicable.
- [ ] Confirm privileged server-side service-role access performs separate ownership/role validation; do not assume RLS covers service-role requests.
- [ ] Verify all auth paths: sign-in, MFA enrollment and challenge, refresh, logout, password reset, OTP expiration/replay and account/role changes.
- [ ] Verify booking or inventory concurrency using synthetic simultaneous requests and a real staging database, including cross-resource overlaps.
- [ ] Verify payment state transitions in sandbox if a payment feature exists; no paid entitlement from a failed or unverified transaction.
- [ ] Verify rate limits and abuse detection across multiple app instances if the deployment scales horizontally.
- [ ] Audit backend, frontend, mobile API, file uploads and background workers for input validation, XSS, injection, CSRF, SSRF and authorization gaps.
- [ ] Run dependency, container and Git-history secret scans; manually triage results; ensure no secrets are present in client bundles.
- [ ] Validate CSP, CORS, cookie security, cache controls, network boundary and deployment permissions without breaking UX.
- [ ] Check privacy statement, consent, data minimization and lawful retention against actual implemented data flows.
- [ ] Verify encrypted backups with a **successful restore test**; record the restore date and recovery owner.
- [ ] Verify migration ordering, applied-history reconciliation, backwards compatibility and data preservation; no blind migrations or production resets.

### A3. Release evidence and decision
- [ ] All critical/high confirmed risks are resolved and **retested**; any exception is explicit, scoped, time-limited and approved.
- [ ] Functional regression tests and application lint/typecheck/build pass on the intended release commit.
- [ ] Staging configuration is isolated: no live keys, customer data, email recipients, databases or production deploy hook.
- [ ] An approved release, smoke-test and rollback procedure exists; owner authorizes the actual deployment.
- [ ] Report gaps and untested areas; do **not** call source-only reviews production validation.

**Gate A result:** `PASS / BLOCKED / UNVERIFIED / N/A`  
**Release commit / environment / evidence:** `TODO`  
**Auditor + owner sign-off:** `TODO`

---

## GATE B — Real-money payment go-live gate (mandatory if any live payments exist)

**Purpose:** No payment feature becomes real-money capable until **every applicable control below** has been checked, including reconciliation and operational response. Applies to Stripe, PayPal, local processors, subscriptions, marketplaces, manual/cheque payments, and mobile in-app purchase integrations as appropriate. Provider-specific tests must follow current official vendor documentation.

### B1. Merchant, merchant-of-record and compliance
- [ ] The owner confirms correct legal business identity, processor account activation, authorized country, settlement currency and bank account.
- [ ] Document who is merchant of record, who receives funds, who owes refunds, who calculates taxes, and any marketplace / connected-account obligations.
- [ ] Confirm applicable tax configuration, inclusive/exclusive display, GST/HST/VAT rules, invoices/receipts and refund tax adjustments with a qualified professional.
- [ ] Map PCI DSS responsibilities and any required self-assessment/attestation with the payment provider. Hosted checkout may reduce exposure but does not automatically remove all merchant obligations.
- [ ] Confirm refund/cancellation/dispute terms presented to customers match operational policy and applicable law.
- [ ] No credit card numbers, CVV/CVC, magnetic-stripe or other prohibited payment-authentication data stored in the app, logs, database or telemetry.
- [ ] Fraud/risk features, 3-D Secure/SCA where applicable, payment-method restrictions and dispute-handling procedures are reviewed with the provider.

### B2. Keys, endpoints and environment separation
- [ ] Live payment mode requires an explicit configuration gate and owner's written approval; development/staging always rejects live credentials.
- [ ] Test and live API keys, publishable keys, webhook signing secrets, merchant IDs, tax configuration and event destinations are correctly separated.
- [ ] Every live webhook endpoint is HTTPS, mapped to the right account, with the correct unique signing secret; event subscriptions match the app's state machine.
- [ ] Secret values are in a secure runtime secret manager, not Git, build arguments, `NEXT_PUBLIC_*`, logs, front-end bundles or AI prompts.
- [ ] Keys have least privilege where supported and documented rotation/revocation procedures.
- [ ] Production deployment cannot be triggered by an unapproved feature-branch push; live-mode settings cannot be changed through ordinary user/admin inputs.

### B3. Checkout, order state and financial correctness
- [ ] Checkout uses immutable server-derived order contents: SKU/lesson, quantities, currency, price, promotion, tax, purchaser and order ID.
- [ ] Browser manipulation of amount, tax, currency, customer ID, order ID, discount or price ID does **not** alter the authoritative payable amount.
- [ ] The backend ties payment provider session/intent to the specific internal order and its expected amount, currency and state.
- [ ] Payment success redirect, browser callback or client-supplied `paid` field **cannot** grant paid products or mark an order settled.
- [ ] Fulfillment happens only after a provider-verified successful payment; delayed payment methods are modeled as pending until settled.
- [ ] Checkout expiry, failed payments, aborted checkout and inventory holds have documented recovery behavior and cannot lock slots indefinitely.
- [ ] Paid package credits, licenses, subscriptions, bookings and other entitlements are issued **exactly once** and are atomic with order state or use a durable, recoverable fulfillment process.
- [ ] Partial payments, split tenders, manual payments, cheque pending/cleared, refunds and credits cannot be incorrectly represented as fully paid.
- [ ] Negative amounts, zero-cost loopholes, double discounts, currency conversions and credit-balance manipulation are rejected or intentionally supported under explicit policy.

### B4. Webhooks and provider events
- [ ] Verify webhook signatures against the raw body according to provider guidance; reject missing/bad signatures and wrong environment/account.
- [ ] Verify event object type, linked order, amount/currency and expected payment state before processing.
- [ ] Persist event IDs (or other robust idempotency keys) and exercise identical retries, out-of-order delivery and simultaneous webhook processing.
- [ ] Duplicate success events **never** duplicate booking sessions, entitlements, receipts or financial ledger entries.
- [ ] Late success after expiry, asynchronous success/failure, reversal, refund, dispute and chargeback result in deliberate reconciled states.
- [ ] Webhook errors are observable and retryable; failures are not silently acknowledged as successful before durable processing.
- [ ] Webhook endpoints are rate/resource bounded and log safe identifiers only—never raw secrets or card data.

### B5. Refunds, chargebacks and privileged operations
- [ ] Refunds, payment waivers, manual-paid markings, bank adjustments and payout changes require server-side privileged authorization; maker/checker approval where risk warrants.
- [ ] Refund amount cannot exceed refundable balance; multiple partial refunds and repeat events reconcile correctly.
- [ ] Refunds and disputes adjust entitlements/booking policy only according to explicit business rules; customer and admin records remain auditable.
- [ ] Manual/cheque payment entries include verified clearance state; typing a receipt number alone is not evidence of settlement.
- [ ] All finance actions have immutable/auditable actor, timestamp, order, amount, reason and provider reference, with sensitive data redacted.
- [ ] Stripe dashboard, bank account and payout access are protected by MFA and restricted permissions.

### B6. Test-mode certification and controlled live smoke test
- [ ] Separate test account(s), synthetic customers, test cards/provider fixtures and a test webhook endpoint are used for the full pre-production flow.
- [ ] Automated tests cover success, failure, duplicate, delayed, expired, tampered, refunded/disputed and race-condition scenarios.
- [ ] Admin sees payment states consistent with provider dashboard and database; end-user sees accurate receipt/status without exposing other customers' data.
- [ ] Owner approves a **small, legitimate live transaction** using an authorized payment method after other gates pass; reconcile the actual processor charge, customer receipt, internal order and bank/settlement status.
- [ ] Owner approves and, when supported, verifies a corresponding low-value live refund or an alternative documented provider-safe verification.
- [ ] Confirm fees, settlement currency, taxes, exchange differences and refund/chargeback procedures; never assume sandbox behavior exactly matches production.
- [ ] Confirm customer support contact, dispute owner, incident on-call, alert routing and manual reconciliation fallback.
- [ ] Live transaction checks are planned to avoid burdening real users; do not perform unapproved charges/refunds or invent a testing transaction.

### B7. Payment-specific operational alerts
- [ ] Failed/unprocessed webhook, unusual refund, manual-mark-paid, payout-account change and reconciliation mismatch produce monitored alerts.
- [ ] Thresholds for payment fraud, spikes, retry storms and suspicious chargebacks are configured and tested with synthetic events.
- [ ] The team has a documented safe response for disabling new checkouts **without losing existing paid orders or webhook processing**.

**Gate B result:** `PASS / BLOCKED / UNVERIFIED / N/A`  
**Payment provider / exact account mode / configuration version:** `TODO`  
**Test transaction evidence (sanitized) / reconciliation result:** `TODO`  
**Owner approval for real payments:** `TODO`  
**If BLOCKED: live payments MUST remain disabled.**

---

## GATE C — Post-launch monitoring, incident response and periodic re-audit

**When:** Continuously after launch, and again after any auth, payment, database, deployment or data-policy change. Set cadence based on business risk and staffing.

### C1. Continuous detection and alerts
- [ ] Log and alert on failed admin login/MFA, unusual role elevation, permission changes, suspicious OTP requests and repeated rejected authorization attempts.
- [ ] Alert on high-volume booking attempts, double-booking conflicts, payment/credit balance anomalies and unusual cancellations/refunds.
- [ ] Monitor webhook success/error/retry backlog and settlement-reconciliation differences.
- [ ] Monitor Supabase/database error spikes, query/resource saturation, authentication errors, backups and recovery-point age.
- [ ] Monitor container restarts, VPS resource exhaustion, certificate expiry, DNS changes, exposed services and deployment failures.
- [ ] Log who deployed each production version and when; alert on unapproved branch/secret/configuration changes.
- [ ] Restrict logs and analytics: redact OTPs, keys, tokens, card data, licence numbers and unnecessary PII; enforce log retention.
- [ ] Test alerts using synthetic or controlled events; confirm a real owner receives them and knows the response procedure.

### C2. Repeatable security cadence (adapt to project risk)
- [ ] **Each pull request:** secret scan, dependency review, static checks, unit/authorization regression tests and code review.
- [ ] **Each release:** targeted RLS/grants, API authorization, OTP, admin MFA, payments and booking-concurrency checks for changed code; verify migrations and deployment gates.
- [ ] **Weekly:** review high-severity security alerts, failed webhooks, abnormal admin actions and backup status.
- [ ] **Monthly:** check dependency/OS/container patches, service-role/key access, least privilege, backup success and monitoring thresholds.
- [ ] **Quarterly or after major architecture change:** cross-account isolation test, penetration-test scope review, recovery drill, threat model update and permissions audit.
- [ ] **Annually / when law or business changes:** privacy/retention, PCI/payment responsibility, incident response contacts and relevant provider/account settings review.
- [ ] Increase cadence after incidents, new threats, higher transaction volume or newly discovered vulnerabilities.

### C3. Response and recovery
- [ ] Maintain an incident runbook for suspected data leak, account takeover, payment fraud, ransomware, provider outage and database corruption.
- [ ] Identify authorized people who can isolate a service, revoke a token, rotate a key, disable checkout, invalidate sessions or roll back a deployment.
- [ ] Never simply delete compromised logs: preserve necessary evidence with access controls and record incident timing.
- [ ] Verify alerts reach an owner, that an incident can be escalated promptly, and that support can give accurate customer information without leaking data.
- [ ] Restore from known-good backups in an isolated environment, verify data integrity and reconcile bookings/payments after recovery.
- [ ] Review breach notification and reporting obligations with appropriate legal/privacy expertise based on jurisdiction and affected information.
- [ ] Document root cause, remediation, post-incident tests and prevention changes.

### C4. Metrics, evidence and accountability
- [ ] Maintain an issue register with owner, severity, due date, evidence, compensating controls and retest outcome.
- [ ] Track unresolved critical/high findings, vulnerable dependencies, unauthorized-access test coverage, webhook failure rate, backup restore recency and deployment-change history.
- [ ] Distinguish `configured`, `verified in staging`, and `verified in production` statuses.
- [ ] Re-run the applicable gates after meaningful changes; the passing result of an old release does not certify a new release.

**Gate C status:** `ACTIVE / INCOMPLETE / NOT STARTED`  
**Last review / next review / alert owner:** `TODO`  
**Open security findings / unresolved incident actions:** `TODO`

---

# 16. Standard audit execution contract for any AI coding agent

Use this exact workflow **each time this file is added to a new repository**:

1. Detect the actual stack, routes, data classes, providers, deployment and current branch. Read project instructions and previous findings first.
2. Fill in the scope record and establish authorized test boundaries. **Never assume the repository owner has authorized a production penetration test.**
3. Produce a read-only threat model, complete relevant checklist sections 1–11, and mark every applicable item `PASS`, `FAIL`, `NOT TESTED`, or `N/A` with evidence.
4. Identify which lifecycle gates apply: **A always**, **B for any app with live payments**, **C for all deployed apps**.
5. Prioritize verified exploitable risks before defense-in-depth changes; give minimal fixes and negative/positive regression tests.
6. Request explicit approval before changing code, hosted configuration, migrations, credentials, release branches or payment mode.
7. Use isolated local/staging resources and synthetic data for active testing. Do not use customer data in tests.
8. Implement only approved fixes; rerun the exact failed tests and broad regression/build checks.
9. Require stage-specific owner sign-off and deployment approval. Produce a final evidence-based report with all gaps clearly identified.
10. Save the audit report and repeat the audit after releases and on the operational cadence above.

**Required final report sections:**

- Executive summary and precise release/commit/environment
- Applicable standards and audit scope
- Attack surface and trust boundary map
- Findings by severity, confidence, evidence and remediation status
- **RLS matrix** for every relevant table/role/operation, including tests of service-role boundary
- Authentication, admin/OTP and cross-account negative test results
- Payment lifecycle and live-payment gate results, when applicable
- Booking/business-logic/concurrency tests, when applicable
- Hosting/CI/CD, secrets, backup and privacy assessment
- Monitoring/alerting and incident readiness
- Test execution evidence, untested areas, remaining risks and owner approvals
- **Gate A / Gate B / Gate C decisions**

**Final decision rule:** A passing checklist is not a promise of zero vulnerabilities. The app must remain `UNVERIFIED` when critical boundaries such as production RLS, authorization, payment integrity, or backups have not been independently checked. Any **confirmed, unresolved critical/high exploit that could expose users or money blocks affected release/payment activation** until remediated and retested, with exceptions handled through a formal risk-acceptance process rather than silent omission.

**Reusable AI coder instruction:**

> Read `SECURITY_AUDIT.md` completely and perform an evidence-based audit for this project. Start read-only. Do not claim PASS based on code presence alone. Run only authorized local/staging active tests with synthetic data. Include the table-by-table RLS/grants matrix where a row-level database is used. Apply Gate A before launch/major releases, Gate B before real-money activation, and Gate C after deployment. Report findings and test gaps, then wait for explicit approval before fixing, pushing, deploying or modifying production.

## Project-specific appendix — Wisdom Driving Academy (remove or replace for other projects)

- **Architecture:** Next.js 16, Supabase PostgreSQL/Auth, Stripe Checkout (test mode at last report), email OTP, Hostinger VPS + Dokploy.
- **RLS focus:** bookings, lesson/package credits, student records, staff profiles, booking tokens, OTP tables, payment/order records, migrations and SECURITY DEFINER RPCs. Guest booking access uses backend OTP/token authorization; don't assume students have Supabase Auth identities.
- **Outstanding verification from previous audit:** duplicate `0058` migration version, effective hosted RLS/grants, staging student A/B isolation, Stripe webhook replay, concurrent booking conflicts, auth cookie/MFA compatibility, retention enforcement, VPS and deployment configuration.
- **Local development guardrails:** separate local database and Stripe Test Mode; never expose live customer data or server-side keys. Existing checks must be rerun on the actual release commit.
- **Production safety:** The site is public even if current records are dummy. Changes to GitHub `main`, production Supabase, Dokploy or payment mode require explicit approval.

**Use on new apps:** copy this file into the repository, fill in the scope record, delete or replace the Wisdom-specific appendix, and ask the AI coder: **“Read `SECURITY_AUDIT.md` and audit this application. Start read-only, produce evidence-backed findings, and do not modify, push or deploy without approval.”**
