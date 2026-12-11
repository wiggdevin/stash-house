# Task: score one site benchmark run against the fixed rubric (read-only critic)

You are one of two independent critics. Score alone. Do not look for or read another critic's file.

## Inputs (read only; change nothing in them)
- Rubric: scripts/site-bench/RUBRIC.md (read it fully first, including the N/A rules and the functional checks)
- Cases (the prompts given to the site agent): scripts/site-bench/cases.json
- Run: the run folder the lead names (manifest.json; per case a folder with chat.ndjson and, per make, html/, shots/ at 1440, 820 and 390, links.json, site-state.json, and a scroll sequence where the case has motion)

## What to do
1. For each of the 6 first prompts (p1-a1, p1-a2, p2-a1, p2-a2, p3-a1, p3-a2) and the 4 follow-ups that built a site (f1, f3, f4, f6): open the screenshots and LOOK at them (first and full, all three widths; every scroll step for p3), read the HTML, and read links.json. Score each rubric dimension that applies, 0 to 10, with one sentence of evidence that names the file you saw it in. Use the anchors; do not be generous. A score above 7 needs a stated reason.
2. Run the rubric's functional checks from the stored artifacts and report pass or fail for each.
3. For each first-prompt site, list the 3 to 5 worst visible defects, worst first. Each defect: what is wrong, where (file and section), and which shot shows it.
4. Across all sites, list the defect patterns that repeat in two or more sites, with a count. This list matters most: it decides what the product team fixes next.

## Rules
- Read-only work. Do not start servers, do not open ports, do not run the benchmark, do not touch any `data` folder, do not use the network, do not spend money.
- Write one file only: OUTFILE (given below). Plain short sentences. Start with a table: one row per case, one column per dimension, plus the case average. Then the functional checks, then per-site defects, then the repeated patterns.
- Say at the end what you did not look at.

## Done check
OUTFILE exists, has the score table with every applicable cell filled, and the repeated-pattern list. Reply with the path, the average per first-prompt case, and the top 5 repeated patterns.
