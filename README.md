# DSH FOFA

DSH web 插件：两套独立的账号体系，同一份 `accounts.json`。

| 账号类型 | 登录凭据 | 额度 | 查询 | 下载 |
|---|---|---|---|---|
| `auth: "cookie"` | Cookie（`fofa_token`） | `api.fofa.info` 网页端点（Web 额度） | `/v1/search` | `/v1/m/search/download` + `/v1/m/downloads` + 取文件 |
| `auth: "api_key"` | API Key | `/api/v1/info/my` | `/api/v1/search/all` | `/api/v1/search/next` 游标翻页 |

cookie 账号**不提取、不使用、不保存 API Key**；api_key 账号不使用 Cookie。

## 端点对照

| 用途 | cookie 账号 | api_key 账号 |
|---|---|---|
| 额度 | `GET /v1/m/data_usage/consumption` → `data.current.pools[]`；回退 `m/profile`(data_limit) − `m/data_usage/month`(已用) | `GET /api/v1/info/my` → `remain_api_query` / `remain_api_data` / `remain_free_point` / `fofa_point` |
| 查询 | `GET /v1/search?qbase64=&filter_type=&page=&size=`（`size` ≤ 100） | `GET /api/v1/search/all?key=&qbase64=&fields=&page=&size=&full=&r_type=json` |
| 下载 | `POST /v1/m/search/download`（提交）→ `GET /v1/m/downloads`（轮询记录）→ `GET https://fofa.info<link_path>`（取文件） | `GET /api/v1/search/next?…&next=` 逐页取全量 |

`api.fofa.info` 的请求都要带 FOFA 前端 RSA-SHA256 签名（`signing_key.pem`）+ `app_id`，以及 `authorization: <fofa_token>` 和整串 Cookie。

## 面板

左侧侧边栏（与「插件」「插件市场」「Purge」同级）新增 **FOFA** 面板：

- 顶部：标题 + 两个超大数字 KPI（总下载额度、总查询额度，所有账号求和；查询用琥珀色强调），**两数字中间是「刷新」按钮**（唯一手动刷新入口）。
- 登录：一行共享输入框（支持多行）+ Cookie/API 分段按钮。输入 32 位十六进制时自动切到 API；提交按钮在输入为空时仍可点，点击后给出内联提示（不预禁用）。**批量识别**：输入框每行一个凭据，自动识别 32 位 API Key 与 Cookie（原始串或 `requestHeaders` JSON），通过 `POST /api/local-fofa-quota/accounts` 的 `add-batch` 一次提交、逐条验证写入，返回成功/失败数及失败原因；Ctrl/Cmd+Enter 提交。同一账号再次添加是更新，不会重复。
- 下面：左右两栏卡片——左侧 Cookie 登录账号（蓝点），右侧 API 登录账号（琥珀点），每栏带账号数。表格去掉全边框，只用细横线分隔，表头为「账号 | 有效性 | 下载额度 | 查询额度 | 操作」，每行只显示数字和有效性文字；**有效性列**显示「有效/无效」并带绿/红文字色，有效账号排在前面、无效排在后面（Host 与 Client 双排序）。移除按钮是 SVG 图标，带 aria-label。

设计依据：`ui-ux-pro-max` 的 Exaggerated Minimalism + Data-Dense Dashboard（超大数字、单一强调色、紧凑栅格、语义色令牌）；图标全部为 inline SVG（无 emoji），支持 `focus-visible`、`prefers-reduced-motion`，并覆盖空/加载/错误态。

面板数据来自 `GET /api/local-fofa-quota/quota`；增删账号走 `POST /api/local-fofa-quota/accounts`。

### 刷新机制（平时不查询）

- **无轮询、无定时、无 TTL 过期**：Host 把一次采集结果缓存在内存里长期复用，客户端也没有定时器；面板挂载时读一次缓存。
- **手动刷新**：点第一行中间的「刷新」→ `GET /api/local-fofa-quota/quota?force=1` → Host 强制重新采集并更新缓存。
- **下载前刷新**：`fofa_download` 工具执行前先 `sample(true)` 强制刷新缓存，确保网页导出的 `limit` 用当前额度。
- **账号变更后**：增删账号使缓存失效，面板随后的一次强制刷新取到新账号列表。
- 并发读取由 Host 的 `activeSample` 去重；`fofa_quota` 工具也读缓存。

## 时间筛选（最近一周）

`fofa_search` / `fofa_download` 的 `filter_type` 参数支持 `last_week`（最近一周）、`last_month`、`half_year`、`last_year`、`all`、`custom`。只对 cookie 账号（网页端点）有效；api_key 账号的官方 API 没有时间筛选参数（只有 `full`）。

## 文件

- `index.js`：Host 插件，额度路由、账号增删路由、三个 Agent 工具。
- `client.js`：Web 插件，左侧栏 FOFA 面板（`sidebar.panellist` + `main`）。
- `accounts.example.json`：账号配置结构示例，所有值均为占位符；复制为 `accounts.json` 后填入自己的凭据。真实的 `accounts.json` 已加入 `.gitignore`，不会随插件发布。
- `signing_key.pem`：api.fofa.info 请求所用的 RSA-SHA256 签名私钥，来源于 FOFA 网站的**公开前端代码**（前端公开下发，非任何用户账号凭证），可随插件发布。
- `test.mjs`：`node test.mjs` 离线冒烟测试，不访问网络、不需要真实账号。

## 工具

| 工具 | 说明 |
|---|---|
| `fofa_quota` | 两个账号的剩余额度 |
| `fofa_search` | 按账号类型自动选端点查询 |
| `fofa_download` | 按账号类型自动选端点下载到会话工作目录 |

## 账号配置

账号保存在本地 `accounts.json`（权限建议 600，已加入 `.gitignore`，不会随插件发布）。每条账号用 `auth` 字段区分两套体系：

| auth | `cookie` 字段内容 | 端点族 |
|---|---|---|
| `cookie` | 完整 Cookie 字符串（含 `fofa_token`） | 网页端点 |
| `api_key` | 32 位十六进制 API Key | 官方 API 端点 |

仓库内的 `accounts.example.json` 给出结构示例，值全部为占位符（`account-a` / `account-b`、`REPLACE_WITH_YOUR_COOKIE`、`REPLACE_WITH_32_CHAR_API_KEY`）。按示例结构创建自己的 `accounts.json` 并填入凭据即可，可添加任意多条账号。

cookie 账号的 Cookie 中可能带有 `key` 字段（其 API Key），但按设计 cookie 账号不提取、不使用它；`api_key` 账号走官方 API 端点族。

## 已知限制

- 官方 API 的 `search/stats`、`host/{host}` 对免费用户返回 `[-403] 访问权限不足`。
- 免费账号的 API 额度（`remain_api_query` / `remain_api_data`）为 0，`api_key` 类型账号查询/下载会被拒；免费额度只在网页端点生效。
- 网页导出的 `file_name` 只接受中文/英文/数字/`-`/`_`（否则 `[-618]`）。
- 网页导出按 `limit` 提交，超出账号 `web_data` 剩余额度会被拒。
