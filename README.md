# Sharedien Media Connector for CHILI GraFx

A GraFx Studio **Media connector** for the [Sharedien](https://www.sharedien.com/) DAM, built on the
[studio-connector-framework](https://github.com/chili-publish/studio-connector-framework) and modelled on the
[Canto media connector](https://github.com/spicy-labs/canto-media-connector).

> **Status: proof of concept.** Search, category browsing, placing images, image variables and output have been
> tested against a Sharedien test tenant. See [Before production](#before-production) for what still needs to change.

## What it does

| Studio | Sharedien Public API v15 |
| --- | --- |
| Search | `POST /api/v15/entities/search` (assets, cursor paging, scoped to a Sharedien *browser*) |
| Folder view | `GET /api/v15/browsers/{browser}/categories` and `GET /api/v15/categories/{id}/children` |
| Detail / metadata | `GET /api/v15/assets/{id}` |
| Download | `GET /api/v15/assets/{id}/derivations/{type}` → signed storage URL |

### Download sizes

Each Studio download size tries these Sharedien derivations in order; the first one that exists and is `Finished` is used.

| Studio | Derivations |
| --- | --- |
| `thumbnail` | `Thumbnail` → `Screen` |
| `mediumres` | `Screen` → `screen_large` → `Thumbnail` |
| `highres` | `screen_large` → `Screen` → `Print` → `Original` |
| `fullres` | `Print` → `Original` |
| `original` | `Original` |

Override per environment with the `DERIVATION_MAP` runtime option (JSON), e.g.
`{"fullres":["Original"]}`.

## Authentication

Deployed connectors use **GraFx-managed authentication** (`oAuth2ResourceOwnerPassword`, the Sharedien password grant).
The GraFx proxy requests the token and adds the `Authorization` header to Sharedien API calls.

Signed storage URLs carry their own signature and are fetched **without** an `Authorization` header: the connector sends
`X-GraFx-Proxy-Exclude-Headers: Authorization` so the GraFx proxy strips its token for those requests.

> **Note:** the POC uses Sharedien's public `sharedien-api` client. GraFx requires a client secret, so a placeholder
> secret is configured; this only works because Sharedien skips the secret check for that public client. For production,
> use a dedicated client ID and secret from Sharedien (see [Before production](#before-production)).

Set the auth for both Studio (`browser`) and output (`server`) — the command asks for the password and deletes the
temporary file afterwards:

```powershell
$p = Read-Host "Sharedien password"; $f = Join-Path $env:TEMP "sharedien-auth-$([guid]::NewGuid()).json"; @{ name = "Sharedien password grant"; clientId = "sharedien-api"; clientSecret = "not-required"; scope = "sharedien-api"; tokenEndpoint = "https://id.<tenant>.sharedien.com/connect/token"; username = "<service-account>"; password = $p; bodyFormat = "formUrlEncoded" } | ConvertTo-Json | Set-Content $f; foreach ($u in "browser", "server") { npx connector-cli set-auth -b https://<env>.chili-publish.online/grafx -e <env> --connectorId <connector-id> -au $u -at oAuth2ResourceOwnerPassword --auth-data-file $f }; Remove-Item $f; Remove-Variable p
```

Don't run `set-auth` with `--verbose`: it prints the request, including the password.

## Configuration

### Runtime options (environment level)

| Option | Default | Description |
| --- | --- | --- |
| `BASE_URL` | — (required) | Sharedien API host, e.g. `https://api.<tenant>.sharedien.com` |
| `BROWSER_ID` | `assets` | Sharedien browser whose category tree is shown and searched |
| `LANGUAGE` | `en` | Data language for translated values (sent as `X-Data-Languages`) |
| `DERIVATION_MAP` | — | JSON override of the download size mapping |
| `WIDTH_PROPERTY` / `HEIGHT_PROPERTY` | — | Property definitions holding the image dimensions |
| `DEBUG` | — | Any value enables debug logging |
| `TOKEN_URL`, `USERNAME`, `PASSWORD`, `CLIENT_ID`, `SCOPE`, `DEV_PROXY_URL` | — | **Local debugging only**, see below. Never set these on a deployed connector: runtime options are sent to the browser. |

### Connector options (template level)

| Option | Description |
| --- | --- |
| Folder view | Browse categories instead of a flat search list |
| Root category ID | Limit browsing and search to one category and its sub-categories |
| Fixed search term | Always applied in addition to what the user types |

## Development

```powershell
npm install
npx connector-cli build
```

### Local debugging

`connector-cli debug` runs connector requests straight from the browser, and Sharedien doesn't allow `localhost` as a
CORS origin. Run the dev proxy alongside the debugger:

```powershell
node dev/cors-proxy.mjs
```

```powershell
npx connector-cli debug -p 3300
```

In the debugger's **Runtime options**, set `BASE_URL`, `DEV_PROXY_URL=http://localhost:3399`, and `TOKEN_URL`,
`USERNAME`, `PASSWORD`. With all three login options set, the connector requests its own token (self-managed mode)
instead of relying on the GraFx proxy. Leave the debugger's **Authorization Header** empty.

The proxy only forwards to `*.sharedien.com` and logs whether an `Authorization` header was sent, never header values or
bodies.

### Publishing

```powershell
npx connector-cli login
```

```powershell
npx connector-cli publish -b https://<env>.chili-publish.online/grafx -e <env> -ro BASE_URL=https://api.<tenant>.sharedien.com --proxyOption.allowedDomains api.<tenant>.sharedien.com id.<tenant>.sharedien.com storage.<tenant>.sharedien.com
```

Add `--connectorId <id>` to update an existing connector. Connectors created with the CLI are disabled; enable them with
`npx connector-cli update ... --connectorId <id> --enabled true`.

## Before production

**Authentication and security**
- Use a dedicated Sharedien API client with a real client ID and secret, ideally the client credentials flow, instead of
  the public `sharedien-api` client with a placeholder secret.
- Use a read-only service account, limited to the categories templates should use.
- Remove the self-managed login options (`TOKEN_URL`, `USERNAME`, `PASSWORD`, `CLIENT_ID`, `SCOPE`, `DEV_PROXY_URL`)
  from the production build.
- Keep `allowedDomains` limited to the customer's own Sharedien hosts.

**Functional**
- Filter to image assets; check what PDF, vector and video derivations return.
- Check whether `Print` (larger than the original, possibly CMYK) is the right file for `fullres`.
- Fill in width and height (`WIDTH_PROPERTY` / `HEIGHT_PROPERTY`).
- Include metadata properties in search results if metadata mapping is needed.
- Optional status/approval filter.
- Page through categories with more than 200 children (TODO in `getChildCategories`).
- Support Studio sorting; handle 404, 429 and timeouts; retry derivations that are still processing.

**Testing and packaging**
- Folder view in Studio, `connector-cli stress`, and a `tests.json` for `connector-cli test`.
- README screenshots, `iconUrl`, versioning and changelog; distribute through Connector Hub.
