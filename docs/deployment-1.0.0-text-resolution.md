# 1.0.0：一次识图、文字选义与独立 AI 补充

部署日期：2026-10-23。客户端版本仍为 1.0.0，必须导入本次重新生成的 AIX；旧包不会发送新增物品说明或使用新补充接口。

## 实际链路

1. 用户主动拍照，整张照片只交给乐奇宿主模型一次。返回中文名称、规范日语、平假名、英文物品含义、具体物品说明、确切别名、可见性、把握度与位置。
2. `/v1/resolve` 的确定性命中直接出卡；其余进入完整词典查询。多候选使用独立 `LanguageModel` 文字会话选义，输入首轮物品证据与词典候选，不复制视觉会话，也不重发照片。
3. 选义只能选择实际返回的候选身份。改名不得偷换物体含义，候选不合适时保留待核对。词典连接错误不能转成“未收录”。
4. 完整词典确实没有候选、且字段门槛满足时生成标注来源的 AI 补充卡。音频准备调用 `/v1/supplements`；服务端复核正式词形/别名冲突，优先复用已保存的 AI 记录及音频。
5. 新记录先查可用真人/预置音频；未覆盖时调用现有服务端语音链路，保留完整音频检查和有界重合成。音频有效后，将元数据、音频、校验和原子保存。

AI 补充始终是 AI 来源，不是 JMdict 词条或人工审校。相同词形下不同读音、不同释义不强行合并；冲突保留待核对。首轮把握度和自动音频检查都不能保证事实完全正确。

## 接口与存储

- `POST /v1/supplements`，`apiVersion: 1`，`action: lookup`，`items` 最多 10 项，完整请求最多 16 KiB。
- `POST /v1/supplements`，`action: prepare`，单个 `item`；成功返回 `status: ready` 和独立 `ai:<sha256>` 记录。
- `GET /v1/supplements/<sha256>/audio` 返回 PCM WAV，客户端检查版本、身份、格式和时长。
- 输入只包含 `id/japanese/reading/chinese/meaning/objectDescription/lookupNames`。不接收照片、用户身份、音频 URL 或模型原始会话。
- 文件位于 `/var/lib/aiui-lexicon/supplements-v1`，利用已有 systemd `StateDirectory` 写权限。每条是元数据与 base64 音频的单个 JSON，临时文件写完后原子替换。
- 上限为 5,000 条、256 MiB；全局音频准备并发 2、有界排队。满额时明确失败，不覆盖旧词或无限扩容。损坏记录不作为命中。
- 旧 `/v1/learn` 历史数据保留；新正式客户端停止调用该接口，也不会把重复出现次数当成核验结果。

## 正式部署

活动目录：`/opt/aiui-lexicon/releases/1.0.0-text-resolution-20261023-r2`。

仅部署以下运行文件及一个声明 `type: module` 的 `package.json`：

- `lexicon-service/server.mjs`、`lexicon-service/supplements.mjs`
- `speech-service/verified-queue.mjs`
- `modules/wav.js`、`modules/speech-protocol.js`、`modules/speech-validation.js`、`modules/pronunciation.js`、`modules/words.js`

未上传 `.env`、AIX、照片或完整工作目录。发布文件设为 0644、目录 0755，供 DynamicUser 读取。首次尝试因开发机源文件的 0600 权限不能读取而自动回滚；修正发布权限后 r2 成功上线。

配置位于 `/etc/systemd/system/aiui-lexicon.service.d/20-supplements.conf`：

```ini
[Service]
Environment=SUPPLEMENT_DIR=/var/lib/aiui-lexicon/supplements-v1
Environment=SUPPLEMENT_SPEECH_URL=http://127.0.0.1:18790/v1/speech
Environment=SUPPLEMENT_MAX_ENTRIES=5000
Environment=SUPPLEMENT_MAX_BYTES=268435456
Environment=TRUST_LOCAL_PROXY=1
```

现有语音服务未启用客户端 token；启用时需通过服务端私密配置设置 `SUPPLEMENT_SPEECH_TOKEN`，不能写入仓库或 AIX。

nginx 的 `/v1/supplements` 前缀代理到 18791，请求体 16 KiB，读取超时 40 秒。原词典、确定性查询、音频和语音服务路由保留。

## 回滚

备份：`/opt/aiui-lexicon/backups/1.0.0-text-resolution-20261023-r2`。回滚时恢复该目录中的 `nginx.conf`，删除本次新增的 `20-supplements.conf`，将 `current` 原子指回 `/opt/aiui-lexicon/releases/1.0.0-object-sense-20261023`，执行 `daemon-reload` 并重启 `aiui-lexicon`；nginx 配置检查通过后再 reload。补充词库可以保留供恢复，不必删除。客户端同时导入旧 AIX 才能完整恢复旧流程。

## 证据与边界

- `output/text-resolution-2026-10-23/deployment/deploy-result-r2.json`：实际发布目录和文件校验和。
- `output/text-resolution-2026-10-23/deployment/live-smoke.json`：真实 HTTPS 调用，固定测试词“スマホスタンド”首次准备 823 ms，独立客户端再次准备与下载 42 ms；来源 `verified-tts`，服务重启后记录和音频一致。该测试词保留在 AI 补充库内，不属于 JMdict。
- `output/text-resolution-2026-10-23/all-tests-final.log`：自动回归。
- `output/text-resolution-2026-10-23/ui/`：官方 Ink 运行时、受控宿主输入的交互截图和请求证据。

真实 HTTPS 耗时不包含拍照或识图。受控 Ink 回归不是实体眼镜、真实乐奇模型准确率或扬声器人工听音验证。
