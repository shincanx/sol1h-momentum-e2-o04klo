# Solana 1H Momentum Rotation Top-3

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/shincanx/sol1h-momentum-e2-o04klo/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/shincanx/sol1h-momentum-e2-o04klo/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)


Entry for the make.fun bounty [Solana 1H Bar Paper Sprint (Dec 26)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-00ada55c): a deterministic paper-trading bot on hourly Solana-ecosystem bars (`solana-bars-1h`, `bars-forward-72h`, ranked by `net_pnl`).

## Strategy

Momentum rotation, long only, no leverage:

- **Ranking** — every 4 bars, each symbol is scored by volatility-normalised relative strength: 3h / 6h / 12h returns (weights 0.5 / 0.3 / 0.2) divided by hourly sigma × √horizon, so steady climbers compete fairly with volatile memecoins.
- **Deployment by breadth** — breadth is the share of symbols with a positive score. At ≥3/7 positive the bot holds the top 3 at 25% of equity each (75% deployed); at 1–2/7 it steps down to the top 2 (50%); at 0/7 it sits in cash. Only positive-score symbols are bought.
- **Hysteresis** — a held name one rank below the cut survives unless the challenger beats its score by >25%; sizes are corrected only past a 25% drift from target, keeping fee churn down.
- **Risk brakes** — a 3% per-position stop (close vs average cost, checked every bar) and a latched 4% equity drawdown brake: sell everything, pause 12 bars, then re-enter at half size (top 2, 12.5% cap) for the rest of the window.

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol directly using only `node:readline` — no dependencies, no clock, no randomness; identical inputs produce byte-identical order logs.

## License

MIT — see [LICENSE](LICENSE).
