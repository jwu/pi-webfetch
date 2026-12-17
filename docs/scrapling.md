# Scrapling 抓取逻辑

GitHub 和 Gist 使用 `gh`，YouTube 和 Bilibili 视频使用 `yt-dlp`。其余 URL 由 `extensions/pipeline.ts` 调度。

## 原生 HTTP 和回退

默认先用 `fetch` 请求一次，按响应类型处理。Markdown 模式会在 Accept 中优先请求 `text/markdown`。

- 图片直接返回，上限 20 MiB。原生文档读取上限为 8 MiB。
- Markdown、纯文本和 JSON 可以直接读取。显式 `json` 模式要求 JSON 媒体类型和合法 JSON，不交给 Scrapling。
- HTML 默认直接交给 Defuddle。显式 `html` 和 `text` 模式用 LinkeDOM 清理和提取正文。
- 请求或转换失败、内容为空、Markdown 命中明显验证页或 JavaScript 占位提示时，尝试 Scrapling。HTTP 404 和 410 直接结束。
- 站点映射指定仅使用浏览器时，网页抓取跳过原生 HTTP。

普通网页共享 60 秒预算，原生请求 10 秒，Fetcher 15 秒，StealthyFetcher 30 秒。取消会终止抓取并阻止后续尝试。每次 Scrapling 调用结束后清理中间目录，截断时另存的完整输出保留。

## 执行命令

`webfetch` 通过 Scrapling CLI shell 执行内嵌 Python 代码：

```bash
scrapling shell -L warning -c "..."
```

Python 代码里会使用：

```python
from scrapling.fetchers import Fetcher, StealthyFetcher
from scrapling.core.shell import Convertor
```

内容抽取使用：

```python
Convertor._extract_content(page, extraction_type=mode, main_content_only=True)
```

## URL 和 mode 处理

执行前会先规范化 URL：

- 去掉首尾空白
- 校验 URL 是否有效
- 只允许 `http:` 和 `https:`
- 去掉 fragment/hash

支持的 mode：

- `markdown`
- `html`
- `text`

## Defuddle 默认行为

对 Scrapling 路由，默认 Markdown 输出会使用 Defuddle：

1. Scrapling 先用 `html` mode 抽取主内容 HTML
2. Defuddle 把 HTML 转成 Markdown

也就是说，用户请求：

```json
{ "mode": "markdown" }
```

默认实际管线是：

```text
Scrapling html -> Defuddle markdown
```

可以通过配置关闭 Defuddle：

```json
{
  "webfetch": {
    "useDefuddle": false
  }
}
```

关闭后，Scrapling 会直接抽取 Markdown。

## 抓取策略

Scrapling 0.5 之后只有两种策略：浏览器后端收敛到 patchright 一套，原来的 `DynamicFetcher`
已被上游移除（见「为什么没有 `dynamic` 策略」）。

| 策略 | Scrapling API | 说明 |
|---|---|---|
| `fetcher` | `Fetcher.get(url)` | 静态抓取，最快 |
| `stealthy` | `StealthyFetcher.fetch(url, network_idle=True, wait=3000)` | 浏览器抓取 + 反检测 |

默认顺序：

```text
fetcher -> stealthy
```

### 可选的 RemoteSession

仅全局 `webfetch.remoteSession.cdpUrl` 可以启用远程抓取，支持 HTTP(S) 和 WS(S) 浏览器端点。单次 20 秒，总预算 80 秒。JSON、GitHub 和视频路由不变。

- `preferredDomains` 接受主机名数组，匹配域名本身及其子域名。命中时先尝试一次 `remote`，失败后沿用原有策略。若改用公开内容，结果会提示可能不完整。
- 只有名单命中并明确设置 `reuseContext: true` 才会复用默认上下文。共享标签页通过 CDP 拦截名单外的文档导航和跳转，不限制所有子资源请求。
- 未命中或名单为空时，原有策略优先，最后才用隔离的 `remote`。项目设置不能更改名单或登录态。

使用 Scrapling 0.5.4 的 `AsyncRemoteSession`。等待可见正文最多 5 秒，随后留出 500 毫秒供页面更新。沿用相同的质量判断和 MCP 引导。端点只经子进程环境传入，远程驱动的原始日志不返回给模型。

用临时 Chromium 验证隔离、复用、取消和标签页清理：

```bash
WEBFETCH_TEST_CHROMIUM=/path/to/chromium bun test --timeout 45000 tests/remote.test.ts
```

### 为什么没有 `dynamic` 策略

Scrapling 0.4 的 `DynamicFetcher` 走纯 Playwright，`StealthyFetcher` 走 patchright。0.5
把纯 Playwright 后端整个删掉，`DynamicFetcher` 与 `DynamicSession` 一并移除，浏览器抓取
只剩 patchright。保留一个与 `stealthy` 等价的 `dynamic` 只会让同一个页面被同一个后端抓
两次，因此这里直接把它从策略表里去掉。

### 站点特定映射

部分站点会跳过默认顺序，直接使用指定策略：

| 域名 | 策略 | 原因 |
|---|---|---|
| `shadertoy.com` 及子域 | `stealthy` | 常见 Cloudflare 防护 |
| `x.com` / `twitter.com` 及子域 | `stealthy` | SPA 和反爬行为明显 |

## 单个策略的成功条件

某个策略只有同时满足以下条件才算成功：

1. Scrapling 命令正常运行
2. HTTP status 不是 `>= 400`
3. `_extract_content` 返回非空内容
4. 如果启用 Defuddle，Defuddle 转 Markdown 成功且非空
5. Markdown 通过本地规则检查，且未被可选的 LLM 判断为不可用

失败会记录到 `errors`，然后尝试下一个策略。

## Defuddle 失败时的重试

当启用 Defuddle 时，每个 Scrapling 策略是独立尝试的：

```text
fetcher html -> defuddle
  如果失败：记录错误，继续 stealthy

stealthy html -> defuddle
```

因此 Defuddle 对某个策略失败不会立即结束整个工具调用。

## 质量判断

如果配置：

```json
{
  "webfetch": {
    "qualityJudge": true
  }
}
```

则 Markdown 内容会交给模型判断是否可用。

会被判为不可用的情况包括：

- 主要是导航栏、页脚、版权声明
- 验证码 / Cloudflare challenge
- 错误页
- 与请求 URL 无关

如果判断不可用，会把该策略当作失败并继续尝试下一个策略。

如果质量判断本身失败，则 fail open：使用已抓到的内容，不让工具不可用。

## 进度状态

Scrapling 会产生以下 progress phase：

| phase | message 示例 |
|---|---|
| `starting` | `starting scrapling shell (fetcher → stealthy)` |
| `trying` | `trying fetcher` |
| `extracting` | `extracting markdown with fetcher` |
| `success` | `fetcher succeeded` |
| `failed` | `fetcher failed: HTTP status 403` |
| `converting` | `converting cleaned HTML with Defuddle (fetcher)` |
| `judging` | `judging content quality (fetcher)` |

工具渲染会展示 phase、cli、strategy 和 message，例如：

```text
extracting: scrapling fetcher — extracting html with fetcher
```

## 失败处理

如果 Scrapling 不存在，底层 `spawn` 会返回类似：

```text
spawn scrapling ENOENT
```

当网页策略全部失败时，错误正文会引导 Agent 通过直接工具或 codemode 查找 Chrome DevTools MCP，并建议在新后台标签页读取快照。插件只返回 `details.fallback` 建议，不会直接操作浏览器。取消、404/410、JSON 错误和下载大小限制不会触发该建议。

HTTP 200 也可能是加载占位、登录提示或纯导航。匹配明确特征时继续下一策略，直到取得可用正文或耗尽策略。

失败结果会设置：

```ts
isError: true
phase: 'failed'
```

## 输出和截断

成功结果会包含头部信息：

```text
URL: ...
Status: ...
Fetcher: fetcher
Strategy: ...
Mode: markdown
Scrapling-Mode: html
Converter: defuddle
Content-Length: ...
```

如果输出超过 pi 的标准限制，会截断展示，并把完整内容写入临时文件：

```text
Full output: /tmp/pi-webfetch-.../content.md
```
