# The judge of survival mode

A Cloudflare Worker with one Durable Object. It knows who commands the network: home, or the stand-in on another machine while home is dark. It asks on Telegram before it changes anything, and goes on by itself when nobody answers. It knows no names, no devices and no database.

| File            | What it does                                                                             |
| --------------- | ---------------------------------------------------------------------------------------- |
| `src/rules.js`  | All decisions. Pure: `step(state, event, now, random)` gives `{state, answer, messages}` |
| `src/worker.js` | Signatures, storage, alarm, Telegram                                                     |
| `src/texts.js`  | What the bot writes, in Italian and English                                              |

## Addresses

- `POST /v1/request`: signed requests of home (`setup`, `hello`, `off`) and of the stand-in (`watch`). A judge that remembers nothing answers `hello` with a `challenge`, which the next `setup` has to repeat. A valid signature with a counter that did not rise gets 409 with the highest counter known.
- `POST /v1/telegram`: what Telegram brings, with the secret that the judge chose itself.
- `GET /v1/key`: the public key of the judge, and whether it has to be set up (`lost`). The key is made in the object the first time it is asked for, and its private half never leaves the storage. Compare it once with the one that home shows.

## Tests

`npm ci && npm test` takes about a minute. Nothing leaves the machine: workerd runs here and Telegram is make-believe.

- `rules.test.js`: each rule by itself.
- `orders.test.js`: every order of faults around the real `rules.js`, in a small model (see the top of `orders.js` for what it leaves out). It also takes rules out one at a time and checks that the search then finds the fault.
- `worker.test.js`: the Worker over HTTP.

## Putting it up

1. `npm ci && npm test`. `wrangler` is pinned with everything else, so `npx` fetches nothing newer.
2. `npx wrangler deploy --var HOME_KEY:<public key of home>`. The free plan is enough. **Every** later deployment repeats `--var HOME_KEY:...`: without it the judge answers 503 to everybody and survival mode is off. Look afterwards with `neronet-standin -check` on the other machine.
3. Everything else, the token of the bot too, comes from home in its signed `setup`, and goes again with `off`.

The storage holds the token, the shares of the box keys and the private key. Whoever has the Cloudflare account can give a grant, so it needs two-factor authentication.

## What a day costs

Free plan, per day. Beyond a limit Cloudflare refuses requests and bills nothing.

|                                         | Used                                                             | Limit     |
| --------------------------------------- | ---------------------------------------------------------------- | --------- |
| Requests to the Worker                  | 2,880 (home and the stand-in, one a minute each)                 | 100,000   |
| Requests to the object, alarms included | 4,320                                                            | 100,000   |
| Rows written                            | 5,760 (one for each of the 4,320 events, one for each alarm set) | 100,000   |
| Rows read                               | under 30,000                                                     | 5,000,000 |
| Duration                                | 10,800 GB-s if it never sleeps (0.125 GB for 86,400 s)           | 13,000    |

The three rows of a quiet minute are measured by a test, the other figures are counted from the code. A message on Telegram adds two or three rows. Somebody who floods the address can use up the day: then nobody can stand in until the limit starts anew, but nobody gets a grant either, and home goes on.
