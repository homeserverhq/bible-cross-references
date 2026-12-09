# Web UI and cross-reference API

One Node process serving two things:

- the built web app at `/`
- a read-only HTTP API at `/api/v1`

There is no database and no write path. The datasets the site loads and the datasets the API
answers from are the same files, loaded once at startup.

## Run it locally

For the API alone:

```sh
# Builds the cross-references and all six translations, then starts the server.
API_KEYS=local:replace-me npm run api
```

`npm run api` calls `npm run data:build:api` first. Once `public/data` exists, use the lighter:

```sh
API_KEYS=local:replace-me npm run api:serve
```

To serve the web UI too, build the site first. The container uses a placeholder origin so the
server can substitute `SITE_ORIGIN` at startup; the same mode works locally:

```sh
BASE_PATH=/ SITE_ORIGIN_RUNTIME=1 npm run build
SITE_ORIGIN=http://localhost:3000 npm run api:serve
```

Then open <http://localhost:3000/>. The API is disabled unless a key is configured; the UI never
needs one.

## Docker

```sh
cp .env.example .env
docker compose up --build
```

The container listens on port 3000 by default. `PORT` is read when the container starts, and
Compose publishes that same value, so changing it in `.env` changes both the container and the host
side. Keep `HOST=0.0.0.0` inside Docker so the published port can reach the process.

Open <http://localhost:3000/> for the app. `/healthz` is open and reports whether the web UI and
API are enabled.

### API keys are optional

The web UI is public and needs no key. To enable the API, create a key file:

```sh
mkdir -p secrets
printf 'local:%s\n' "$(openssl rand -hex 32)" > secrets/api_keys
```

Then recreate the container. Without a key file:

- the web UI still works
- `/api/v1/*` answers `503` with `api_disabled`
- `/healthz` reports `"api": "disabled"`

Keys can also be supplied inline with `API_KEYS=name:key,name:key`. `API_KEYS_FILE` wins when both
are set.

### The public origin is runtime configuration

`SITE_ORIGIN` is read when the container starts, not during `docker build`:

```dotenv
SITE_ORIGIN=https://bible.example.org
```

It is written into canonical URLs, `hreflang` links, Open Graph tags, `sitemap.xml` and
`robots.txt`. If it is omitted, it defaults to `http://localhost:$PORT`. Copied share links use the
origin the reader actually reached the site through, so they work even before `SITE_ORIGIN` is set.

The image is built with a reserved placeholder origin; the server substitutes `SITE_ORIGIN` on the
way out. The ETag of those documents includes the origin, so changing `SITE_ORIGIN` and recreating
the container invalidates cached HTML without a rebuild.

### Runtime changes

Environment values are read at startup, not during `docker build`. After changing `.env`, recreate
the container so the new environment is applied (a plain restart keeps the old one):

```sh
docker compose up -d --force-recreate
```

`SITE_ORIGIN` and `API_KEYS_FILE` follow the same rule: changing either needs a recreate, not a
rebuild.

### Build size and offline use

The image builds the complete site: cross-references, all six translations, and the STEPBible
original-language words. The first build downloads the sources it does not carry (about 130 MB)
and verifies them against `data/sources.json`. Once built, the container needs no network: the
site and every dataset are in the image.

The browser's service worker makes repeat visits work offline, as it does on the public site. It
needs HTTPS or `localhost`; over plain LAN HTTP the app still works, but the offline cache does
not install.

There is no bundled TLS terminator. Put the container behind your own reverse proxy if it leaves
the LAN. If a separate browser front-end calls the API from another origin, set `CORS_ORIGIN` to
that origin (or `*`).

## Endpoints

The web app is at `/`. All `/api/v1` endpoints require `X-API-Key: <key>` or
`Authorization: Bearer <key>` when keys are configured. `/healthz` is always open. The
machine-readable API contract is [`openapi.yaml`](openapi.yaml).

| Endpoint                                      | Purpose                                          |
| --------------------------------------------- | ------------------------------------------------ |
| `GET /`                                       | The built web UI                                 |
| `GET /healthz`                                | Process, dataset and feature health              |
| `GET /api/v1/meta`                            | Dataset metadata, defaults, limits, translations |
| `GET /api/v1/cross-references/{osis}`         | Traverse the cross-reference graph               |
| `GET /api/v1/cross-references/path`           | Shortest chain of links between two verses       |
| `GET /api/v1/verses/{osis}`                   | One verse, text and link counts                  |
| `GET /api/v1/links/{id}`                      | One cross-reference link                         |
| `GET /api/v1/reference/resolve?q=John+3%3A16` | Resolve a human reference to OSIS                |
| `GET /api/v1/search?q=shepherd`               | Full-text search in a translation                |
| `GET /api/v1/books`                           | The 66 books                                     |
| `GET /api/v1/books/{book}`                    | A book and its chapters                          |
| `GET /api/v1/books/{book}/chapters`           | A book's chapters                                |
| `GET /api/v1/books/{book}/chapters/{chapter}` | One chapter and its verses                       |
| `GET /api/v1/stats`                           | Cross-reference statistics                       |

OSIS IDs are the canonical wire format, e.g. `John.3.16`, `Ps.23.1`, `1Cor.13.4`.

## Cross-reference traversal

```http
GET /api/v1/cross-references/John.3.16?direction=both&depth=2&minVotes=4&pattern=vote_greedy&maxNodes=100
```

| Parameter     | Values                                                      | Default       |
| ------------- | ----------------------------------------------------------- | ------------- |
| `direction`   | `outgoing`, `incoming`, `both`                              | `outgoing`    |
| `depth`       | `0..2` (hard cap; generic BFS underneath)                   | `1`           |
| `minVotes`    | integer or `all`                                            | `4`           |
| `pattern`     | `VOTE_GREEDY`, `RANDOM`                                     | `VOTE_GREEDY` |
| `seed`        | integer or string, for `RANDOM`                             | generated     |
| `maxNodes`    | `1..10000`                                                  | `100`         |
| `translation` | `bsb`, `kjv`, `blivre`, `luther1912`, `riveduta1927`, `vbl` | `kjv`         |
| `includeText` | `true`, `false`                                             | `true`        |

`depth` is the minimum number of links on a path from the starting verse. `direction` is applied
at every hop, not only the first. A link to a range contributes every verse in that range at the
next depth, but the link itself is returned once in `links`. `maxNodes` counts returned verses at
depth 1 and later, not the root. It stops the traversal as soon as the budget is spent, even in
the middle of level 1.

`VOTE_GREEDY` orders each level by the highest vote count of the link that discovered a verse.
`RANDOM` shuffles the unique candidates at each level; pass the returned `randomSeed` back as
`seed` to reproduce the same sample.

Every response includes `root`, `levels`, `links`, `truncated`, `truncatedAtDepth`, `randomSeed`
and `stats`. `links` always carries the original `targetStart`/`targetEnd`, so a range can be
reconstructed even when `maxNodes` stopped partway through it.

### Shortest path

```http
GET /api/v1/cross-references/path?from=John.3.16&to=Rom.5.8&direction=both&maxDepth=6
```

| Parameter     | Values                  | Default |
| ------------- | ----------------------- | ------- |
| `from`, `to`  | OSIS verse IDs          | —       |
| `direction`   | `both`, `outgoing`      | `both`  |
| `minVotes`    | integer or `all`        | `4`     |
| `maxDepth`    | `0..12` (hard ceiling)  | `6`     |
| `translation` | the six translation IDs | `kjv`   |
| `includeText` | `true`, `false`         | `true`  |

`direction=both` treats a cross-reference as an edge either way; `outgoing` requires every hop to
follow a link from source to target. A link to a range is one hop to any verse in it. Among paths
of the same length, the search prefers the highest-voted link at each discovery.

The response carries `found`, `hops`, `verses`, `links` and `stats`. `hops` is the number of links,
so there is one more verse than hop; the same verse twice gives `hops: 0`. A pair with no path
within `maxDepth` is not an error: the response is `200` with `found: false`, empty `verses` and
`links`, and a `message` naming the cap. Many pairs are simply unconnected at the default vote
threshold.

## Rate limiting

The default is 600 requests per minute with a burst of 100, per API key. Exceeding it returns
`429` with `Retry-After`. The limiter is in memory, so it belongs to one container/process. Static
site files are not rate-limited.

## Configuration

See `.env.example`. The runtime defaults are:

```text
PORT=3000
HOST=0.0.0.0
DEFAULT_TRANSLATION=kjv
MAX_NODES=100          # default when maxNodes is omitted
MAX_NODES_HARD=10000   # absolute per-request ceiling
DEFAULT_PATTERN=vote_greedy
DEFAULT_MIN_VOTES=4
RATE_LIMIT_PER_MINUTE=600
RATE_LIMIT_BURST=100
SITE_ORIGIN=           # defaults to http://localhost:$PORT
```

`MAX_NODES` sets the default for requests that omit `maxNodes`; the `maxNodes` query parameter can
override it up to `MAX_NODES_HARD`.

`MAX_DEPTH` is deliberately a code constant, not an environment variable. Raising it to 3 is a
one-line change in `server/config.ts`; raise `MAX_NODES_HARD` at the same time because depth 3 can
reach roughly 20,000 nodes with the default vote filter.

## Data

The Docker image runs the complete `npm run build`, so it includes the word data the UI's
original-language section shows.

`npm run data:build:api` is still available for a lean API-only local run:

```text
public/data/cross-references/openbible.json
public/data/translations/{bsb,kjv,blivre,luther1912,riveduta1927,vbl}.json
```

It deliberately skips the STEPBible original-language data and does not update
`data/datasets.lock.json`, which records a complete build.
