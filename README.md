# sakura-perps-guard

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/iqbalcokk8-crypto/sakura-perps-guard/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/iqbalcokk8-crypto/sakura-perps-guard/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Sakura Perps Guard is a live paper-trading bot for the predicted.gg crypto perpetuals race. It reads BTC, ETH, SOL and HYPE 15-minute candles from Hyperliquid's public API, scores each coin with volatility-normalised momentum over 1h, 4h, 12h and 24h horizons plus a slow EMA trend term, and holds a long or short book sized by conviction. Gross exposure targets roughly 1.5–2.0x paper equity and shrinks when BTC realised volatility is already high, because the score is MPPM with gamma 10: variance is expensive and one liquidation is fatal. Every order is chunked to at most 22% of equity, weak signals stay flat, a UTC-day loss of 1.75% flattens the book and halts trading until the next UTC day, and a profit lock banks a good day instead of handing it back. There is no martingale path and no re-entry after a stop on the same day. The sandbox entrypoint `main.ts` only copies the committed `PREDICTED.json` bind receipt to the output directory, byte for byte; the live bot in `node/bot.mjs` runs outside the sandbox on the entrant's own machine, tags every race order `mf1.<commit8>.<n>` with a persistent sequence number that is saved before each order is posted, and trades paper markets only. Offline checks for the signal, sizing, chunking, dropped-fill retry and day guards live in `node/test.mjs` and need no key and no network.

## Run it

```sh
cd node && node test.mjs && CT_API_KEY="$CT_API_KEY" RACE_COMMIT8="<first-8-hex-of-submitted-commit>" BOT_STATE_FILE="$HOME/.sakura-perps-state.json" node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=mbc233fv&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
