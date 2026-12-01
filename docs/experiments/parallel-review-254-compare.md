### Serial vs two-slot parallel: Jiaze-Li/SpinLab#254 @ d37ab9a6
Real executions used: 16/16. Serial end-to-end 572.9s, 577.1s (mean 575.0s); parallel 350.4s, 400.4s (mean 375.4s); speedup 1.53x.

| run | slots | end-to-end | max concurrency | credited files | findings added | failed | in/out/reasoning tokens | batch start-end (s) |
|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 572.9s | 1 | 30 | 3 | 0 | 1743730/40270/30906 | 1: 0-159.3; 2: 159.3-381.4; 3: 381.4-482.9; 4: 482.9-572.9 |
| 2 | 2 | 350.4s | 2 | 33 | 4 | 0 | 1754745/40369/31663 | 2: 0-103; 1: 0-204.2; 3: 204.2-346.2; 4: 204.2-350.4 |
| 3 | 2 | 400.4s | 2 | 30 | 2 | 0 | 1800506/40556/30744 | 2: 0-166; 1: 0-180.4; 3: 166-278.5; 4: 278.5-400.4 |
| 4 | 1 | 577.1s | 1 | 31 | 2 | 0 | 1549428/33939/25025 | 1: 0-137.7; 2: 137.7-237.5; 3: 237.5-431.3; 4: 431.3-577.1 |

Source: workflow run 46642350322, pinned SpinLab #254 HEAD d37ab9a6, executor at pr-bot 05de4d0. Numbers and enums only; nothing was written to #254.
