# pi-webfetch

A [pi](https://github.com/earendil-works/pi-mono) package that adds a `webfetch` tool for reading web URLs as clean Markdown, HTML, text, or YouTube metadata JSON.

`webfetch` is optimized for agent use:

- Direct image responses are downloaded as visual input for image-capable models, with inline terminal preview where supported.
- General web pages are cleaned into readable content.
- GitHub URLs are fetched with `gh` for better repository, issue, PR, file, and directory results.
- YouTube and Bilibili video URLs are fetched with `yt-dlp` for video metadata and transcripts.

## Install

```bash
pi install npm:@johnnywu/pi-webfetch
```

Or via local path in `~/.pi/agent/settings.json` while developing:

```json
{
  "packages": ["~/dev/jwu/pi-webfetch"]
}
```

## Requirements

- pi `>=1.6.0`
- Node.js `>=22.19.0`

Install the optional CLI tools for the URL types you want to support:

| URL type | Required executable | Notes |
|---|---|---|
| Direct images | none | Detected by response `Content-Type`; JPEG, PNG, WebP, GIF, and AVIF up to 20 MiB |
| Static pages, Markdown, text and JSON | none | Native HTTP fetch with bundled HTML extraction |
| Dynamic pages and fallback | `scrapling` | Used when native extraction fails, for browser-only sites, or for HTML to Markdown with Defuddle disabled |
| GitHub / Gist | `gh` | Must be installed and authenticated for private or rate-limited content |
| YouTube / Bilibili videos | `yt-dlp` | Used for video metadata and transcripts; YouTube playlists and channels are also supported |

Defuddle is bundled as an npm dependency and is used by default to improve Markdown output for general web pages.

## Tool

### `webfetch`

Fetch and clean an HTTP(S) URL.

| Parameter | Type | Default | Description |
|---|---:|---:|---|
| `url` | string | required | HTTP(S) URL to inspect and fetch |
| `mode` | `markdown` \| `html` \| `text` \| `json` | `markdown` | Use `json` for JSON endpoints and yt-dlp metadata. |

Examples:

```json
{ "url": "https://example.com/article" }
```

```json
{ "url": "https://github.com/jwu/pi-webfetch" }
```

```json
{ "url": "https://www.youtube.com/watch?v=PIdETjcXNIk" }
```

```json
{ "url": "https://www.youtube.com/@Brandon-Melville", "mode": "json" }
```

```json
{ "url": "https://www.bilibili.com/video/BV1JiYezaEGE/" }
```

## What you get

### Direct images

For a general URL whose HTTP response declares `image/avif`, `image/gif`, `image/jpeg`, `image/png`, or `image/webp`, `webfetch` downloads the image directly instead of sending binary data to Scrapling. It returns the image as a Pi image content block for visual analysis and, in terminals that support inline images, displays a preview. Downloads are limited to 20 MiB.

### General web pages

The default request prefers Markdown. A single GET can return Markdown, plain text, JSON, an image, or HTML. For HTML, Defuddle extracts Markdown from the original response. Use `mode: "html"` for cleaned HTML or `mode: "text"` for plain text. Cleaned HTML is intended for reading and should be treated as untrusted input.

Use `mode: "json"` for JSON endpoints. The response must have an `application/json` or `+json` media type and parse as JSON. Successful JSON output has no metadata header. Truncated output includes a path to the complete JSON file.

If a request fails, extraction is empty, or Markdown looks like a challenge page, webfetch tries Scrapling Fetcher and then StealthyFetcher. X, Twitter and Shadertoy go directly to the browser for page extraction. HTTP 404 and 410 stop retries. The native request has a 10-second timeout and an 8 MiB document limit. Scrapling strategies use 15 and 30 seconds respectively. General page requests share a 60-second budget.

When page extraction is exhausted, the failed tool result recommends Chrome DevTools MCP if available, including through codemode. The agent can open a new background tab, inspect a snapshot and close that tab. The plugin does not open Chrome itself. Cancellation, HTTP 404/410 and JSON errors do not request browser fallback.

### GitHub URLs

GitHub URLs are routed through `gh`, so common GitHub pages return useful CLI/API content instead of noisy browser HTML. Supported URL shapes include:

- repositories
- users
- issues
- pull requests
- releases
- Actions runs
- gists
- files and directories
- commits and other API-backed paths

### Video URLs: YouTube and Bilibili

YouTube and supported Bilibili video URLs are routed through `yt-dlp`.

Supported inputs include:

- YouTube video URLs and `youtu.be` short links
- Bilibili `/video/...` URLs and `b23.tv` short links
- YouTube playlists
- YouTube channel handles, for example `https://www.youtube.com/@name`
- YouTube channel Videos / Shorts / Streams tabs

For videos, `webfetch` returns metadata and tries to include a transcript. Missing transcripts do not fail the request. For Bilibili, when public metadata has no CC subtitles, `webfetch` retries subtitle extraction with Chrome cookies. Danmaku is not treated as a transcript.

For playlists, `webfetch` returns a flat list of entries.

For channel root URLs, `webfetch` expands available Videos, Shorts, and Streams tabs and merges their entries into one channel result.

`mode: "json"` returns a curated stable JSON shape for YouTube video, playlist, or channel data.

## Configuration

Add `webfetch` settings to `.pi/settings.json` (project) or `~/.pi/agent/settings.json` (global):

```json
{
  "webfetch": {
    "useDefuddle": true,
    "qualityJudge": false,
    "qualityJudgeModel": "google/gemini-2.5-flash",
    "qualityJudgeThinkLevel": "off"
  }
}
```

Project settings override global settings after the project has been trusted by pi.

### Optional Chrome RemoteSession

Webfetch can connect to an existing Chromium browser through the Chrome DevTools Protocol (CDP). This requires Scrapling with AsyncRemoteSession support (tested on 0.5.4). It is disabled unless you set a CDP endpoint in **global** `~/.pi/agent/settings.json`. Project settings cannot enable or override it.

```json
{
  "webfetch": {
    "remoteSession": {
      "cdpUrl": "http://127.0.0.1:9222",
      "reuseContext": true,
      "preferredDomains": ["docs.example.org", "zhihu.com"]
    }
  }
}
```

Use the browser's HTTP debugging address or browser WebSocket endpoint (`ws://` or `wss://`). The example port is illustrative. Webfetch does not start Chrome or read MCP credentials. Keep the endpoint private.

| Requested page | First attempt | Browser context |
|---|---|---|
| Listed domain or subdomain, `reuseContext: true` | RemoteSession | Existing default context |
| Listed domain or subdomain, `reuseContext: false` (default) | RemoteSession | Isolated |
| Other sites or no valid entries | Normal site strategy | Isolated RemoteSession only as a final fallback |

Use hostnames without a scheme, wildcard, port or path. Each entry covers all its subdomains, so prefer specific hosts on shared services. An empty or omitted list disables login reuse even with `reuseContext: true`. JSON mode and dedicated GitHub/video routes keep their usual behavior. If a preferred attempt fails, webfetch can return public content with a warning that it may be incomplete.

The shared tab blocks document navigations outside the list, including redirects. The list does not restrict every subresource, background request or popup. Use a dedicated profile for trusted sites. Pages can change session state, and the agent and any enabled quality judge can receive signed-in content. RemoteSession opens its own tab and closes it on exit.

With RemoteSession configured, the page budget increases from 60 to 80 seconds, including up to 20 seconds for the remote attempt. If the page is still unusable, the tool recommends browser MCP as before. Remove `remoteSession` to disable it.

### Settings

| Setting | Default | Description |
|---|---:|---|
| `webfetch.useDefuddle` | `true` | Convert HTML to Markdown with Defuddle. Set `false` to extract Markdown from HTML with Scrapling instead. Direct Markdown responses need no conversion. |
| `webfetch.qualityJudge` | `false` | Ask a model to reject unusable fetched Markdown, such as boilerplate, captcha/challenge pages, or unrelated content. |
| `webfetch.qualityJudgeModel` | current pi model | Optional judge model in `provider/model` form. |
| `webfetch.qualityJudgeThinkLevel` | `off` | Optional judge thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |

## Output behavior

- Only `http://` and `https://` URLs are accepted.
- Missing CLI executables return a friendly failed tool result.
- Output is truncated with pi's standard limits: 2000 lines or 50 KiB, whichever is hit first.
- If output is truncated, the full extracted content is saved to a temp file and the path is included in the result.

## Internal docs

Implementation details are documented in:

- [`docs/scrapling.md`](docs/scrapling.md)
- [`docs/gh.md`](docs/gh.md)
- [`docs/yt-dlp.md`](docs/yt-dlp.md)

## Development

```bash
# Install dependencies
bun install

# Run tests
bun test

# Type check
bun run typecheck

# Format
bun run format

# Release (local, requires GH_TOKEN and NPM_TOKEN)
gh workflow run release.yml --ref main -f mode=preview
# After a successful preview, publish the same main commit via npm OIDC.
gh workflow run release.yml --ref main -f mode=publish
```

This project uses [semantic-release](https://semantic-release.gitbook.io) with [conventional commits](https://www.conventionalcommits.org/).

## License

MIT
