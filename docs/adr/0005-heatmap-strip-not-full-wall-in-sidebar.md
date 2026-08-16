# Commit heatmap renders as a sliding recent-N-weeks strip in the sidebar, not the full 53-week wall

The 提交热力图 sidebar view renders a sliding strip of the most recent N weeks
ending today, with N adjustable; the full 53-week contribution wall is not shown
inline. Reason: the GitHub-form contribution wall is 53 columns wide (one column
per week, minimum one character per cell), wider than the opencode right
sidebar's ~30-40 column width — confirmed against the omo slim reference
sidebar slot at order 900. Fitting the wall requires either shrinking cells to
sub-character glyphs (illegible) or horizontal scrolling (breaks the
"glanceable rhythm" purpose of the wall).

The strip preserves the wall's value (per-day commit density) at sidebar width;
the full wall's value (year-scale contribution pattern at a glance) is preserved
by opening it through the previously-decided expand overlay (same overlay
mechanism that surfaces a focused day's commit list). One overlay channel does
double duty — full wall / day commit list — which keeps the VNode tree single
and the render code path one.

Stacking N as user-adjustable (per "N 可调" decisions already pinned for both
the heatmap strip and the topology commit count) means config storage is
required for two N defaults; see plugin config file convention (precursor:
`~/.config/opencode/<plugin>.json`, omo slim precedent).
