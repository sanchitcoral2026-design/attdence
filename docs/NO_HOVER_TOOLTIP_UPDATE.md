# Attendance Hover Tooltip Removed

Changes included in this build:
- Removed attendance cell hover tooltip logic.
- Removed mouse enter / mouse leave handlers from attendance cells.
- Removed attendance hover zoom effect.
- Kept click-to-edit attendance cell behavior.
- Kept fixed attendance status legend.

Reason:
This reduces lag while moving the mouse across the monthly attendance grid and improves performance for 50-100 employees.
