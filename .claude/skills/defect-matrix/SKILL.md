---
name: defect-matrix
description: Audit a feature/component for defects by cross-referencing with mature OSS patterns. Produce a prioritized matrix of defects + improvement proposals BEFORE implementing. Use when user says "결함 더 파고들어", "audit this", "find more defects", "improvement proposals first", "이 기능에서 뭐가 잘못됐는지 찾아".
---

# Skill: defect-matrix

Used to systematically audit a feature for hidden defects, cross-reference with proven OSS implementations, and produce a prioritized improvement matrix — **before** implementing any changes.

## When to trigger

- User explicitly asks: "결함 찾아", "audit", "what could go wrong", "find more issues", "improvement proposals", "비교해서 결함 도출"
- User has a working feature but suspects edge cases
- User wants to validate UX patterns against industry conventions
- Just before signing off on a feature ("is this done?")

Do NOT trigger when:
- User just wants something built (no audit asked)
- The change is a one-line bug fix (audit overhead > value)
- The user explicitly says "just implement it"

## Process

### Step 1 — Scope the audit
Identify the feature boundary explicitly. Examples:
- "Read state + count badge on swimlane chips"
- "WebSocket reconnection logic"
- "Form validation in NewSessionForm"

State the scope back to the user in one line. Don't audit beyond it.

### Step 2 — Enumerate failure modes
Walk through these axes deliberately. Skip if not applicable, but DON'T forget to consider:

- **Hooks order / state management**
  - useState lazy init runs once per mount (frozen across prop changes)
  - useEffect dep array misses (missing items → stale closure; extra items → over-fire)
  - early return BEFORE all hooks → React #310
- **Race conditions / async boundaries**
  - markX-on-effect vs markX-on-handler timing
  - in-flight setState → next handler reads old value
  - cleanup handlers running after unmount
- **Off-by-one in cursors / indices**
  - `>` vs `>=` on cursor comparison
  - inclusive vs exclusive bounds on slice/filter
- **Empty / loading / error states**
  - 0 items → does it crash, return null, or render placeholder?
  - First render before data → flash of wrong content?
  - Network error after partial data → stale state?
- **Data invariants**
  - Append-only (transcript.jsonl) → can't retro-fix old records
  - Monotonic (cursor, ULID) → strictly forward-only?
  - Idempotent ops → multiple invocations safe?
- **Cross-component state sync**
  - Two components reading same store → both subscribed?
  - One component writes, others read → stale until re-render?
- **Persistence / storage**
  - localStorage 5MB quota
  - sessionStorage cleared on tab close
  - cleanup of stale entries
- **Multi-tab / multi-instance coherence**
  - storage event listener present?
  - BroadcastChannel for richer signal?
  - Conflict resolution (last-write-wins vs CRDT)?
- **Keyboard / accessibility**
  - Focus trap in modal
  - Tab navigation order
  - Esc / Enter / Arrow key handlers
  - aria-label, role, aria-selected
- **Performance**
  - O(n²) per render
  - CSS animation on element with high paint cost
  - useMemo dep instability (new object each render)
- **UX consistency with proven OSS**
  - Does behavior match user's mental model from Slack / GitHub / Linear / Sentry?

### Step 3 — Cross-reference with OSS
Pick 3-5 mature OSS projects with similar functionality. Skim their actual code.

For chat / read-state / inbox patterns:
- **Mattermost** (Go + React) — server-authoritative `last_viewed_at`, channel-scoped
- **Element / matrix-react-sdk** (TS + React) — `m.read` receipts, room-scoped, server-side
- **Zulip** (Python + JS) — per-message read tracking, `unread_message_ids` Set
- **Rocket.Chat** (Meteor + React) — DB `lr` field, room-scoped
- **Linear** (closed but observable via DevTools) — `markIssueRead` mutation, IntersectionObserver-driven
- **GitHub Notifications** (closed) — thread-scoped cursor, `is:unread` query filter
- **Sentry** (Python + React) — fingerprint grouping, per-user `GroupSeen` boolean
- **Mastodon** (Ruby + React) — server `last_read_id` + localStorage cache
- **Discord** (closed) — `read_state` per channel, last_message_id cursor
- **Slack** (closed) — `last_read_ts` per channel, marker-line UX

For other domains, swap in equivalents (e.g. CodeMirror / Monaco for editor, react-flow / dagre for graph layout).

For each OSS reference, note:
- Storage location (server / localStorage / IndexedDB / memory)
- Data structure (cursor / Set / boolean / timestamp)
- Mark-as-read trigger (auto on view / explicit click / scroll / dwell)
- Decrement granularity (batch / per-item)
- Cross-device sync strategy
- The specific file/function that handles the relevant logic, if known

### Step 4 — Build the matrix table

```markdown
## 🔴 High — immediately user-visible wrong signal

| # | Defect | Location | Symptom | OSS comparison | Improvement |
|---|---|---|---|---|---|
| D1 | <one-line> | <file:line> | <user sees> | <OSS does X> | <our fix> |

## 🟡 Medium — accumulates as friction

| # | ... | ... |

## 🟢 Low — polish

| # | ... |

## 🔵 Info — checked but not a defect

- <list non-defects with brief justification>
```

### Step 5 — Prioritize + propose
Group defects into:
- **Immediate** (impact × low-effort): suggest applying first
- **Next-PR candidates**: separate scope, clear value
- **Defer**: low impact or high effort

Suggest a sequence with explicit build-and-verify checkpoints between groups.

### Step 6 — Get user confirmation
Present the matrix + priority list. Wait for user pick.
**Do not implement until they confirm.**

If user says "go" / "진행해", apply in priority order with build + restart between groups.

### Step 7 — Sequential application
For each group:
1. Apply changes
2. Typecheck (`npx tsc -p tsconfig.json --noEmit`)
3. Build (`npm run build`)
4. Restart studio / re-run tests
5. Brief verification (curl / read smoke test / key path)
6. Report new bundle hash so user can hard-refresh
7. Move to next group only after current is verified

## Output style

- Use the matrix table format (it scales — small audits use 1 group, big ones use 4)
- Locations should be `file:line` (clickable in most editors)
- "OSS comparison" should cite the actual project + behavior, not generic "industry standard"
- Be terse in cells but precise — if a defect needs more than one line, link to a separate section below

## Example invocation that triggered codification (2026-05-04)

User asked to audit Crumb Studio's read-state + count-badge feature. Process produced 11 defects + 3 priority groups + 4 OSS references (Matrix `m.read`, Sentry `GroupSeen`, Linear `markIssueRead`, Slack marker-line). Two specific defects directly traced to mismatched assumptions vs OSS:
1. `useState(() => init)` snapshot frozen across prop changes → matrix-react-sdk uses `componentDidUpdate(prevProps)` to re-snapshot
2. `markRead` on useEffect[cur] auto-fired on mount → Zulip / Sentry / Linear all only advance on explicit gesture

Both fixes were single-component changes < 20 LOC each, but neither would have surfaced without the OSS cross-reference step.

## Anti-patterns

- ❌ Audit while implementing — always finish enumeration first, then pick what to do
- ❌ Rely solely on memory of "industry standards" without citing actual projects
- ❌ Treat lint/type warnings as defects (they're hygiene; this skill is for behavioral correctness)
- ❌ Skip the priority pass — a flat list of 20 defects loses the "do these 3 first" signal
- ❌ Get permission once, then snowball into out-of-scope rewrites
