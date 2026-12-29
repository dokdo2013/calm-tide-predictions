[![make.fun](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/dokdo2013/calm-tide-predictions/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard)
[![reward](https://make.fun/badge/predicted-predictions-week-01/dokdo2013/calm-tide-predictions/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard)

# calm-tide-predictions

Automated binary prediction market trading bot for `predicted.gg` (`make.fun` `predicted-predictions-week-01`), built with zero external dependencies on Node.js 22+ ESM.

## Strategy

- Polls `predicted.gg` open binary `POLYMARKET` instruments (`/v1/instruments`) and pairs them with live top-volume markets from the Polymarket Gamma API.
- Maps each Polymarket market slug, outcome side (`YES` / `NO`), and CLOB token ID to its canonical `predicted.gg` contract symbol (`_<SIDE>.POLYMARKET`, 64-char SHA-256 truncation rule).
- Filters for near-certain, tight-spread, high-liquidity contracts expiring soon (`ask` in `[MIN_ASK, MAX_ASK)`, `ask - bid <= 0.02`, `liquidityNum >= 20000`, `volume24hr >= 20000`, `endDate` within `MAX_END_DAYS`).
- Selects only the higher-probability side per market, deduplicates by `event_id` (at most 1 symbol per event), and sorts by earliest `endDate` then highest `liquidityNum`.

## Risk Rules

- Total portfolio exposure cap: `equity * MAX_EXPOSURE_FRAC` (default `0.40`).
- Per-position sizing: `max(equity * PER_POSITION_FRAC, min_qty * ask * 1.05)` rounded to 2 decimal places (`notional` market buy), skipping if remaining exposure capacity is below minimum size.
- Caps new entries per cycle at `MAX_NEW_PER_CYCLE` (default `4`) and per-symbol attempts at 3 per UTC day.
- Immediately closes held positions via market sell (`position_effect: 'close'`) when live `ask < STOP_LOSS_PRICE` (default `0.80`); holds when quote is unavailable and lets resolved markets settle naturally.
- Tags every order with `mf1.<RACE_COMMIT8>.<n>` using an atomically persisted sequence counter (`tmp` + `rename`), skips HTTP `422` (`order_refused`) to retry next cycle with a fresh `n`, and backs off up to `300s` after 3 consecutive failed cycles.

## Usage

- Run continuous loop: `CT_API_KEY=... RACE_COMMIT8=... npm start`
- Run single cycle: `ONCE=1 CT_API_KEY=... RACE_COMMIT8=... node bot.mjs`
- Cycle log & state: logs `cycle equity=... exposure=... positions=... orders_placed=... note=ok|err candidates=N new=N`, atomically persists `stats` (`cycles`, `ordersAccepted`, `orderRefused`, `lastAt`) to `STATE_PATH`, and blocks opposite `outcome_side` entries within the same `event_id` (all runtime env vars listed below; no new env vars added).
- Sandbox entrypoint: `node main.ts` (copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` to `MAKEFUN_OUTPUT_DIR`)

## Environment Variables

- `CT_API_KEY`: Required Bearer API key for `predicted.gg`
- `RACE_COMMIT8`: Required 8-hex-character commit identifier (`^[0-9a-f]{8}$`) for `mf1.<RACE_COMMIT8>.<n>` order tags
- `PREDICTED_API_URL`: API base URL (default `https://api.predicted.gg`)
- `POLL_INTERVAL_SEC`: Poll interval in seconds, minimum `10` (default `60`)
- `ONCE`: Set to `1` to run one cycle and exit
- `STATE_PATH`: Atomic state JSON path (default `~/.hana/moneyhunter/predictionsbot-state.json`)
- `ORDERS_LOG`: Order audit JSONL path (default `~/.hana/moneyhunter/predictionsbot-orders.jsonl`)
- `MAX_EXPOSURE_FRAC`: Maximum total exposure fraction of equity (default `0.40`)
- `PER_POSITION_FRAC`: Target notional fraction of equity per position (default `0.03`)
- `MIN_ASK`: Minimum ask price to enter (default `0.93`)
- `MAX_ASK`: Exclusive maximum ask price to enter (default `0.985`)
- `MAX_END_DAYS`: Maximum days until market resolution (default `6`)
- `STOP_LOSS_PRICE`: Stop-loss ask threshold for immediate close (default `0.80`)
- `MAX_NEW_PER_CYCLE`: Maximum new entries per cycle (default `4`)
- `MAKEFUN_BOT_DIR`: Sandbox source directory containing `PREDICTED.json` (default `/bot`)
- `MAKEFUN_OUTPUT_DIR`: Sandbox destination directory for `PREDICTED.json` (default `/output`)

## Files

- `bot.mjs`: Live prediction market trading bot (Node 22+ ESM, stdlib only)
- `main.ts`: Sandbox submission entrypoint copying `PREDICTED.json` to output directory
- `package.json`: Package manifest (`calm-tide-predictions`)
- `LICENSE`: MIT license
- `README.md`: Documentation, badges, strategy, and configuration guide
