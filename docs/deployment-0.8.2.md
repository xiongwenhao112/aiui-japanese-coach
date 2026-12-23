# 0.8.2 预置音频链路部署记录

日期：2026-10-21
服务器：120.53.8.28（os.modverify.cn，OpenCloudOS 9.4，宝塔面板 nginx 1.26.3）

## 变更内容

新增一个只读服务，把「词表 + 预置音频」接进现有域名，不改动原有词典与语音服务。

| 组件 | 位置 | 说明 |
|---|---|---|
| `aiui-lexicon.service` | systemd | 监听 `127.0.0.1:18791`，只读 |
| 服务代码 | `/opt/aiui-lexicon/current` → `releases/0.1.0` | `lexicon-service/server.mjs` |
| 词表 | `/data/aiui-lexicon/lexicon.jsonl` | 291,761 行，103 MB |
| 音频 | `/data/aiui-lexicon/wav/<xx>/<sha1>.wav` | 225,566 个文件，13 GB，位于独立数据盘 `/dev/vdb` |
| nginx vhost | `/www/server/panel/vhost/nginx/aiui-japanese-dictionary-os.conf` | 备份：同目录 `.bak.<时间戳>` |

## 新增路由

| 路由 | 去向 | 用途 |
|---|---|---|
| `GET /v1/lexicon?reading=ほん` | 18791 | 按读音返回词条（汉字/假名/罗马音/词性/中文/音频路径） |
| `GET /v1/lexicon/info` | 18791 | 行数、读音数、音频覆盖 |
| `GET /v1/audio?reading=ほん` | 18791 | 按读音返回预置 WAV（内容寻址） |
| `POST /v1/resolve` | 18791 | 确定性选义：`hit` / `ambiguous`（≤3 候选）/ `miss` |
| `GET /audio/<xx>/<sha1>.wav` | nginx alias | 直接静态访问，便于调试与外部复用 |

原有路由保持不变：

- `/v1/lookup`、`/v1/info`、`/v1/feedback` → `127.0.0.1:18789`（`aiui-japanese-dictionary`）
- `/v1/speech`、`/v1/speech/health`、`/v1/experience` → `127.0.0.1:18790`（`aiui-japanese-speech`）

## 客户端

`japanese-coach-0.8.2-online.aix`：

1. `config.js` 新增 `audioEndpoint: "https://os.modverify.cn/v1/audio"`
2. `modules/services.js#prepareAudio` 先取预置音频；404/失败/时长异常时回落到原有 TTS
3. 命中预置音频时不发起合成，也不触发 ASR 校验

## 回滚

```bash
# 1. 恢复 nginx 配置
cd /www/server/panel/vhost/nginx
cp aiui-japanese-dictionary-os.conf aiui-japanese-dictionary-os.conf.new-link
cp aiui-japanese-dictionary-os.conf.bak.<时间戳> aiui-japanese-dictionary-os.conf
nginx -t && nginx -s reload

# 2. 停用新服务（音频数据可保留）
systemctl disable --now aiui-lexicon
```

回滚后 0.8.1 及更早的客户端仍走 `/v1/speech`，功能不受影响。

## 数据更新

```bash
# 本地重新生成
npm run lexicon:build && npm run lexicon:zh && npm run lexicon:merge
node tools/build-audio-pack.mjs --scope all

# 上传（词表小、音频多），先设置部署账号和主机
LEXICON_SSH_TARGET=deploy@example.com
scp output/lexicon/lexicon.full.jsonl "$LEXICON_SSH_TARGET":/var/lib/aiui-lexicon/lexicon.jsonl
tar cf - -C output/audio-pack wav | ssh "$LEXICON_SSH_TARGET" 'tar xf - -C /var/lib/aiui-lexicon'
systemctl restart aiui-lexicon
```

## 磁盘布局

2026-10-21 新增 20 GB 数据盘 `/dev/vdb`（ext4，卷标 `aiui-data`），挂载到 `/data`，写入 `/etc/fstab` 并带 `nofail`。预置词表与音频全部位于 `/data/aiui-lexicon`，系统盘因此从 92% 降到 58%。

```bash
lsblk -f          # vda 40G xfs / ; vdb 20G ext4 /data
df -h / /data
```

## 注意

- 磁盘：40 GB，部署后剩余约 4 GB，后续扩容或压缩音频前不要再放大文件。
- 音频为 Qwen3-TTS 生成（Cherry 音色），每条过时长门禁，ASR 仅抽样；不是人工听音认证。
- 中文释义为 qwen-plus 生成，标 `chineseSource: model`，不是人工审校。
