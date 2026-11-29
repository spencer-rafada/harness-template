---
name: compare-teams
description: Use when the user asks to compare two teams or asks who is stronger on a map.
---
Steps:
1. Run `query` with `filter: {team: A}`, `group_by: "map"`, `metric: "win_rate"`.
2. Run the same query for team B.
3. Compare only maps where both teams have n >= 2.
4. Answer in this shape:
   - Verdict in one line.
   - One line per map: `Map: A x% (n=..) vs B y% (n=..)`.
   - Note any map skipped because of a small sample.
