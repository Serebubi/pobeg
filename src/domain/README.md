# Domain boundary

The game domain is a pure state machine. It does not import Fastify, Telegram/grammY, PostgreSQL,
Drizzle, operating-system clocks, or global random number generators, as required by
`05_TECHNICAL_SPEC.md`.

T03 exposes the closed phase list and the foundational `MatchState`, `ActionCommand`, `GameEvent`,
and `ResolutionResult` contracts from `game/index.ts`. `ADVANCE_PHASE` deliberately represents
stubbed decisions for the T03 simulation; later rule tasks replace that trigger with concrete game
commands while reusing the same transition primitives and result contracts.

T04 adds the closed `RuleExpression` interpreter, the single state-backed `FactProvider`, ordered
effect application, and pure approach resolution. The escape snapshot owns the team inventory,
scenario flags, visible clues, closed approaches, sabotage state, and terminal outcome. Item relief
is available only to a manageable condition, only through the selected item, and only when the
approach allows that item; critical conditions cannot be relieved by ordinary items.
