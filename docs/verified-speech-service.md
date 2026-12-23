# 已核验日语音频服务 · 0.7.0

入口为 `speech-service/verified-server.mjs`。这是与旧 `/api/speech` 分开的新协议；旧 `server.mjs`、`provider.mjs` 保留，仅供旧联调使用。**不能把旧语音服务直接代理到 `/v1/speech`**：旧服务没有本版词条身份及音频内容核验。

## 当前0.7版部署

独立语音服务已部署，发布版本为 `0.7.0-r2`：

| 项目 | 位置 |
| --- | --- |
| 词音接口 | `POST https://os.modverify.cn/v1/speech` |
| 语音健康检查 | `GET https://os.modverify.cn/v1/speech/health` |
| 内部监听 | `127.0.0.1:18790` |
| systemd服务 | `aiui-japanese-speech.service` |
| 入口 | `/opt/aiui-japanese-speech/current` → `releases/0.7.0-r2` |
| 服务端EnvironmentFile | `/etc/aiui-japanese-speech.env` |
| 持久音频与预算目录 | `/var/lib/aiui-japanese-speech/cache` |
| 只读词库 | 发布目录 `assets/dictionary` 链接已有0.5.0词典的 `assets/dictionary` |

上游百炼凭据只保存在服务器配置中。`npm run build:online` 生成 `japanese-coach-0.7.0-online.aix`，构建时把源码个人联调默认覆盖为 `server`，不会读取或注入本机百炼Key。需要保留个人直连排查时显式执行 `npm run build:personal`，输出含凭据的 `-online-personal.aix`，不可公开分发。

本次仅新增独立语音进程及本域名两条语音路由；原词典 `/v1/lookup`、`/v1/info`、`/health` 继续归原服务。部署检查中其他27个原有服务的主进程和启动时间未变；这不代表尚未进行的多人长期负载或真机测试也已通过。

## 工作方式

1. 接收一张已确认词卡的平假名和词典身份；不接收照片、中文讲解、任意下载地址或客户端提供的密钥。
2. 对词典卡在服务器本地完整 JMdict 再查一次，只有日语词形、读音、候选 ID 对应时才接受其汉字作为允许的转写结果。候选词条 ID、词义编号均由服务器补全，不能用客户端汉字伪造通过。
3. AI 补充词只按提交的平假名准备发音；客户端汉字不会加入转写白名单。原有程序内人工整理的同读音写法仍可按原校验规则接受。
4. 查持久缓存。命中时直接返回已经过自动核验的完整 WAV；未命中时同一词音的请求合并为一个任务。
5. 全局默认两个任务并行。每个任务重用 `createBailianSpeech`，开启 `parallelVerification: true`，同时下载及独立 ASR 转写核验。`retryNetworkErrors: true` 使瞬态网络阶段在剩余总时限内自动重试一次，已完成步骤短暂保留供续做；内容不符仍按原规则丢弃并至多重合成一次。时长、格式、完整内容通过后才能保存和返回。
6. 缓存写入失败会返回准备失败，不把未保存状态伪装成持久命中。核验失败、超时和异常响应不会生成成功缓存。

这里的“已核验”表示通过程序的格式、时长和独立 ASR 全文检查，不是人工认证，也不保证音高重音等所有语音细节完全正确。

## HTTP 协议 v1

`POST /v1/speech`，`Content-Type: application/json`：

```json
{
  "text": "ほん",
  "card": {
    "japanese": "本",
    "hiragana": "ほん",
    "dictionaryStatus": "matched",
    "dictionaryCandidate": "实际候选返回的数字:数字:数字"
  }
}
```

`text` 必须为 1–80 个平假名、长音符、间隔号或普通 ASCII 空格，且至少含一个平假名；不接受制表符、换行、三段讲解或汉字句子。`hiragana` 可以用 `reading` 代替，若同时提供必须一致，包含空格也须逐字对应。`dictionaryStatus` 只接受 `matched` 和 `ai`。`matched` 必须带实际候选 key，服务器重查；`ai` 不使用客户端提供的候选身份。兼容接收 `dictionaryEntryId`、`dictionarySense`、`dictionaryEdition`，但不把这些客户端字段当作可信依据。

成功响应：

- `200 audio/wav`：完整 PCM WAV。
- `X-Speech-Validation`：当前 `SPEECH_VALIDATION_VERSION` 数字。
- `X-Speech-Cache: hit | miss | shared`：持久缓存命中、新准备任务或合并等待已有任务。
- `X-Request-Id`：服务器生成的关联 ID。
- CORS 显式暴露以上响应头；客户端仍必须检查 WAV 和核验版本。

失败响应为 JSON `{ "code": "...", "error": "简短用户提示", "requestId": "..." }`：

| 状态 | 含义 |
| --- | --- |
| 400 / 413 | 无效词卡或请求超过 4 KiB |
| 401 | 配置了可选访问令牌而请求未通过 |
| 422 `WORD_MISMATCH` | 本地完整词典中找不到相同候选与读音，应重新核对词条 |
| 429 | 请求频率、每用户任务数或全局队列达到上限 |
| 503 | 未配置、词典不可用、服务关闭或排队超时 |
| 504 | 单任务超时 |
| 502 | 合成、下载、内容核验或持久保存失败 |

可以重试的限流、排队及超时错误附 `Retry-After`。返回错误后不会先播放尚未核验的音频。

语音进程内部 `GET /health`，公网映射为 `GET /v1/speech/health`，返回服务配置状态、协议与核验版本、缓存占用、全局队列占用；不返回凭据、用户词语或上游签名地址。健康检查说明进程与本地配置可用，不表示实时调用百炼已经成功。公网根路径 `/health` 仍是既有词典健康检查。

## 缓存与并发

持久缓存默认最多 5,000 份、256 MiB，达到任一上限按最近使用顺序淘汰。单个记录用原子重命名保存音频及其 SHA-256、字节数、核验版本；读取时校验摘要及 WAV，损坏或旧核验版本记录直接删除并重新准备。缓存键还包含读音、服务器确认的词形和候选、词库版本、地域、API Host、语音模型、音色。改音色或更新词库不会误用旧身份缓存。

记录以受限权限 JSON 文件保存，音频为 Base64，体积约比原始 WAV 多三分之一。目录不能通过 Web 静态目录公开；一次只运行一个写入该目录的服务实例。缓存通过容量限制控制增长，服务重启后恢复索引并清理未完成临时文件。

默认限制：

| 限制 | 默认值 |
| --- | --- |
| 全局活动语音任务 | 2 |
| 全局等待任务 | 32 |
| 单 IP 活动＋等待任务 | 4 |
| 单 IP HTTP 请求频率 | 120 / 分钟 |
| 单 IP 尚未完成 HTTP 请求 | 12 |
| 全局 HTTP 连接 / 在途请求 | 128 |
| 等待队列时限 | 12 秒 |
| 单语音任务时限 | 30 秒 |
| 上游单次请求时限 | 15 秒 |
| 每日新准备任务 | 1,000（UTC 日界，重启保留） |

调度在等待者之间优先选择与上次不同的 IP，避免一位用户长期占住等待队列；这不是账户级身份鉴权。同一词音的等待者共享任务，其中一位断开不会取消其他人的准备。全局任务时限仍有效，成功后缓存可供原用户重试读取。

0.7.0正式眼镜包最多两路请求、单词25秒、整张照片准备45秒，单卡手动重试总计35秒；服务器分别有12秒排队、30秒任务、15秒上游请求上限。客户端时限可能先到，服务器若仍在自身时限内完成，会保存已核验结果供下次点击复用。超时上限不是预计耗时，也不保证每张照片的全部词都能在预算内完成。

每日预算在开始上游准备前原子预占，并在磁盘中保存，重启不会重置。缓存命中及相同任务的合并等待者不消耗额外预算；失败的准备也计数，防止持续失败反复消耗上游配额。一个准备任务还可能发生网络重试、429退避和内容不符后的重新合成，因此这是任务次数上限，不是精确的金额或上游调用次数承诺。超额后已缓存词仍可播放，新词返回 `429 DAILY_BUDGET`。预算文件损坏时停止新准备，不把它当作零用量。

默认只识别连接来源 IP。启用 `TRUST_LOCAL_PROXY=1` 后，仅接受来自 loopback 的连接所携带的合法 `X-Real-IP`；反向代理必须覆盖该头，不得透传客户端自行填入的值。这样不会把 Nginx 后所有用户错误地合并为一个 `127.0.0.1` 限流桶。校园、家庭等共用公网 IP 仍会共享配额，后续有真实身份系统时可扩展为会话/账户配额。

## 本地运行与独立部署

需要 Node.js 22+（仓库标准），完整 `assets/dictionary`、`dictionary-service/store.mjs` 及它引用的索引模块。语音模块还依赖 `modules/bailian-speech.js`、`speech-protocol.js`、`speech-validation.js`、`wav.js`、`pronunciation.js`、`words.js`；发布时应由导入关系检查确认所有依赖齐全。

使用已有本机配置运行：

```sh
node --env-file-if-exists=speech-service/.env speech-service/verified-server.mjs
```

默认监听 `127.0.0.1:18790`，不会占用原词典端口。启动会通过本地词典 store 检查完整词库，不请求外网语音、不输出 API Key。

环境变量：

- `DASHSCOPE_API_KEY`、`DASHSCOPE_REGION`、`DASHSCOPE_API_HOST`：服务器持有的百炼配置。
- `TTS_MODEL`、`TTS_VOICE`：默认 `qwen3-tts-flash`、`Cherry`。
- `SPEECH_HOST`、`SPEECH_PORT`：默认 `127.0.0.1`、`18790`。
- `SPEECH_CACHE_DIR`：专用持久目录，默认 `./var/verified-speech`；正式服务应指定独立可写绝对路径。
- `SPEECH_CLIENT_TOKEN`：可选 `X-Study-Token` 检查。应用共享令牌只能形成一道访问门槛，不能宣称它提供可靠用户身份或无法提取。
- `TRUST_LOCAL_PROXY`：只有可信本机反向代理时设为 `1`。
- `CORS_ORIGIN`：默认 `*`；CORS 不是身份鉴权。
- `SPEECH_CONCURRENCY`（1–8）、`SPEECH_MAX_QUEUED`（0–256）、`SPEECH_MAX_PER_IP`（1–32）：活动及等待任务限制。
- `SPEECH_REQUESTS_PER_MINUTE`（1–1,200）、`SPEECH_DAILY_PREPARATIONS`（1–100,000）：每 IP 频率和全局每日新准备预算。
- `SPEECH_QUEUE_TIMEOUT_MS`（100–20,000）、`SPEECH_JOB_TIMEOUT_MS`（1,000–45,000）、`SPEECH_REQUEST_TIMEOUT_MS`（1,000–30,000）：有界等待时限。
- `SPEECH_CACHE_MAX_ENTRIES`（1–100,000）、`SPEECH_CACHE_MAX_BYTES`（1 KiB–2 GiB）：持久缓存容量。

构造函数 `createVerifiedSpeechServer(settings, dependencies)` 还允许服务运维代码配置并发、队列、超时、缓存容量和频率。调整应结合实际 API 配额、缓存命中率、失败率及等待耗时，不应仅靠无限加大并发。

本次正式部署使用上述独立进程和专用缓存目录，仅为现有域名增加 `/v1/speech` 与 `/v1/speech/health` 两条路由；现有 `/health` 继续属于词典服务。后续版本应发布新目录并保留上一版本，先本机健康检查，再检查真实公网路径，最后切换应用配置。相同缓存目录可以在停止旧实例后供新版本继续使用，不同时启动两个写入者。

## 回滚和停用范围

语音回滚只涉及此项目：

1. 检查并选择已经保留、与客户端协议兼容的上一个语音release；不能把旧 `/api/speech` 服务当作回滚版本。
2. 停止 `aiui-japanese-speech.service`，将 `/opt/aiui-japanese-speech/current` 切回该release，再启动同一个unit。保留 `/etc/aiui-japanese-speech.env` 和持久缓存目录；不要覆盖词典数据或重置每日预算。
3. 检查内部 `http://127.0.0.1:18790/health`、公网 `/v1/speech/health`，并用已确认词条验证音频接口。核验版本不兼容的旧缓存会按规则失效。
4. 若需要完全停用，只停止该语音unit，并在 `os.modverify.cn` 的配置中移除本次新增的两条语音路由；`nginx -t` 成功后仅平滑reload。保留该域名原有词典路由、证书续签路径和其他站点。

不停止其他服务，不修改共享运行环境；回滚后重新核对原有服务主进程和启动时间。已经安装的正式眼镜包依赖此接口，停用期间新词无法准备发音；必要时另行发布兼容应用版本，不能静默退回包内凭据。

## 已执行的检查与边界

`node --test tests/verified-speech-service.test.mjs` 使用真实本地 HTTP 请求、受控上游响应和临时持久目录验证：重启命中、并发合并、不合格音频不缓存、损坏和旧版本失效、音色隔离、服务端词条检查、代理 IP、排队与限流、容量淘汰和可选令牌。

2026-10-20上线检查包含真实上游与开发机HTTPS取音频，少量样本如下：

| 开发机词音请求 | 观察 |
| --- | --- |
| 手机首次准备 | 约935ms |
| 冰箱首次准备 | 约880ms |
| 键盘首次准备 | S1阶段约15秒超时；随后重试约687ms |
| 已缓存词音 | 约20ms级 |

这些是单词音频接口的少量桌面HTTPS观察，不是眼镜拍照至出卡耗时、P95、人工试听结论或多人负载基准。键盘失败说明真实网络仍可能波动，不能把成功样本当作全部词都能一次完成的承诺。本轮最终包与部署检查记录见[验证记录](verification.md)。上线后仍应抽样真人听音并量测实际成功率、耗时和费用。
# 0.8.1 短词别写与重试修复

2026-10-21 的实际短词对照发现：两种声线均会将 `ボウル` 转写成 `ボール`。JMdict 两种写法属于同一 `1123750` 词条、同一义项 `0`，读音为 `ぼうる` / `ぼーる`；旧校验要求 reading index 和读音字符串相同，因此拒绝这一合法长音别写。旧片假名重试又可能生成完全相同的文本。

现以同entry、同sense、完整转写词形命中和保守长音逐位置比较核验合法别写；不同词条同音、漏音、重复、附加句子及超长音频仍不通过。第二次输入改为与首次不同、对应所选读音的假名写法。未改声线或取消独立ASR。

服务构建：`node tools/build-speech-service.mjs --release 0.8.1`。服务独立发布，兼容已安装0.8.0 AIX，音频协议仍为1，旧严格核验缓存保留。安全日志增加 `reason` / `stage` 白名单分类，HTTP接口保持兼容。详见 `docs/speech-recovery-0.8.1.md`。

