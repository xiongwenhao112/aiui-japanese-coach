# 0.8.0 监控、遥测与受控多人负载

## 范围与数据边界

语音服务增加本机聚合监控；没有修改宿主识图模型、设备相机或其他网站。指标及压测结果不包含照片、词条文本、API密钥、签名音频URL、用户/设备身份。临时 `X-Experience-Trace`（小写字母、数字、横线，最多64字符）只写安全服务日志，配合既有 `X-Request-Id` 联系一次照片的语音请求，不进入聚合接口。

`GET /internal/metrics` 只接受TCP来源为loopback且没有 `Forwarded`、`X-Real-IP`、任何 `X-Forwarded-*` 的请求；配置 `SPEECH_MONITOR_TOKEN` 后还需相同 `X-Monitor-Token`。不应在 nginx 发布此路由，也不要用公共反向代理测试内部指标。内部响应不开放CORS。

最近15分钟最多4096条观察记录、1024个临时场景去重键；同时有固定字段进程累计计数。进程重启清空内存计数，不清空持久音频缓存和每日任务预算。`droppedRecords` 表示超容量被挤出的记录，此时窗口百分位是保留样本而非全量。指标包含语音请求/错误/429/断开、成功时长P50/P95、hit/miss/shared各组时长、命中率、队列、缓存大小、当日已预留新准备任务数。预算按UTC日计算，**任务计数不是人民币费用或精确TTS调用次数**；费用需结合提供商账单。

## 终端遥测

`POST /v1/experience` 仅接收2KiB内JSON，支持单事件或批量：

```json
{"schema":1,"appVersion":"0.8.0","events":[{"schema":1,"traceId":"example-1","event":"start","elapsedMs":0},{"schema":1,"traceId":"example-1","event":"finish","elapsedMs":3000,"outcome":"complete","total":5,"ready":5,"failed":0}]}
```

批量最多12事件、同一trace；整批校验完成后才接收；未知字段、负数时间、矛盾卡片数量、不同trace均拒绝。可选版本须为数字三段版本。事件是start、phase、first-ready、finish；phase为capturing/recognizing/verifying/repairing/preparing；finish为complete/partial/empty/cancelled/error。同trace的start/first-ready/finish及相同phase在窗口内只记一次。无finish不算成功；完成时才上传的客户端被销毁/断网可能丢失整批，**不能据此宣称所有终端的成功率**。指标来源统一标记 `ink-runtime-unverified-device`，不能把浏览器Ink或模拟器叫真机。

每IP每分钟最多60个上报请求、全局每分钟600、IP表最多1024项；与发音限流/预算独立。配置语音共享应用token时，上报也必须携带 `X-Study-Token`。统计是客户端自报且无强用户身份，应与服务端故障日志共同解释，不用来结算。`phaseElapsed` 是从拍照任务开始到达某阶段的累计时间，**不是单阶段耗时**。

nginx只新增精确路由 `/v1/experience` 转发本机18790，保留真实IP头并设置 `client_max_body_size 2k`。新增服务文件须加入服务器构建白名单；监控脚本和systemd文件不能加入AIX。

## 定时健康检查与异常记录

`node speech-service/monitor.mjs` 读取真实 `/health` 和 `/internal/metrics`，两项各5秒期限、禁止重定向。默认仅访问本机HTTP，环境变量：

- `SPEECH_MONITOR_ORIGIN=http://127.0.0.1:18790`
- `SPEECH_MONITOR_DIR=/var/lib/aiui-japanese-monitor`
- `SPEECH_MONITOR_TOKEN`：可选，只用于内部访问，不打印。

每次原子更新权限0600的 `status.json` 和最多200条 `alerts.json`，告警状态改变才追加一条，恢复也记录。阈值：服务/词典不健康、指标不可读、预算不可读或使用80%、最近至少10请求且服务端错误率10%、至少10成功样本P95超过15秒、至少5次429、排队达到队列75%、窗口被截断。仅记录本机状态，无邮件/Slack/第三方消息。缺少样本不填0毫秒。返回非零表示本次异常，systemd下一分钟仍会重试。

模板位于 `speech-service/systemd/aiui-japanese-monitor.service` 与 `.timer`。部署时检查Node绝对路径；CLI入口使用真实文件路径比较，兼容部署的current符号链接；可选 `/etc/aiui-japanese-monitor.env` 只放监控token，不把百炼密钥复制给监控进程。以专用DynamicUser运行、仅自己的StateDirectory可写、每分钟一次；安装启用这两个新单元，不改变其他服务。重启或网络中断后的“异常→恢复”由自动测试覆盖，真实部署仍需确认timer/status文件。

## 有界负载工具

零付费本地受控上游：

```bash
node tools/speech-load.mjs --local --output output/operations-0.8.0/load-local.json
```

使用独立临时缓存，合成/下载/转写均是40ms夹具。10个不同词的冷阶段为4个逻辑客户端、并发4；随后80请求热阶段8个逻辑客户端、并发8。模拟IP头只发给该工具创建的本机服务，用来测试生产队列/缓存代码；结束关闭服务并删除自己的临时缓存。不能拿此P95当云模型/眼镜时延。

公网温和测试（cases必须是当前词典已核对、可供`/v1/speech`接收的请求体数组）：

```bash
node tools/speech-load.mjs --endpoint https://os.modverify.cn/v1/speech --cases output/operations-0.8.0/public-cases.json --users 4 --requests 20 --concurrency 2 --interval-ms 1000 --output output/operations-0.8.0/load-public.json
```

每批最多100请求、20逻辑用户、8并发、20种词，普通paced模式公网发起间隔至少250ms（默认1秒），每请求默认35秒期限。另有有界burst模式，每小批最多8个同时在途请求，前批全部完成后至少等2秒才发下一批；遇429同样停发。peakInFlight是客户端请求直到完整body消费的在途数，不等于服务端工作线程数或真实用户人数。共享应用token通过 `SPEECH_CLIENT_TOKEN` 环境传入。**不预清服务缓存、不更改限流、不伪造公网IP、不自动重试429**；遇到429停止新请求，已在途请求结束后写报告；保留Retry-After值。公网所有逻辑用户共享运行机器IP，因此测试的是多会话和当前IP限制，不代表真实分布式多IP容量。持续长时运行/真实用户网络须另做验收。

报告依据服务器真实X-Speech-Cache分组hit/miss/shared，不把名为cold的场景当作必然冷缓存。请求返回200但WAV或核验版本无效仍计失败。指标为请求数、成功/错误/429、P50/P95以及每个缓存组；不会把失败快速响应混入“成功时长”。输入未知词会新增语音准备，可能产生提供商费用，故建议先对预热结果做热测试，再以小词表量化冷缓存。脚本不执行图片识别。

## 本轮已执行证据

- `node --test tests/operations.test.mjs tests/verified-speech-service.test.mjs`：24/24通过（含既有14项及current符号链接CLI回归）。覆盖内部访问隔离、遥测批量原子验证/去重/限流、预算、队列、公网429停发、监控异常与恢复、容量上限。
- 本地受控负载报告 `output/operations-0.8.0/load-local.json`：10冷+80热，共90/90成功，0错误、0限流；真实生产服务代码只调用10次合成/10次转写夹具，80热请求未重复生成。冷阶段P50/P95为178/187ms，热阶段2/8ms；这些仅为本机夹具结果，不是真实模型、服务器网络或眼镜表现。
- 已部署并实际验证监控timer：`output/release-0.8.0/deployment.json` 显示新语音/词典服务和timer均active，存在真实monitorLastCheck与`speech-error-rate-high`告警。该告警对应测试中的真实语音失败，并非监控本身故障；没有为了得到绿色状态而忽略失败。CLI的current符号链接问题已修复并有子进程回归测试。
- 部署对照检查了26个其他服务，进程/启动状态无变化；17份nginx配置中仅本应用自己的域名配置改变，其余16份未动。新增监控只写自己的目录。
- 公网有界burst报告 `output/operations-0.8.0/load-public-burst.json`：8逻辑客户端、16个已预热词、64请求，实际客户端peakInFlight=8；64/64返回有效已核验WAV，全部hit、0错误、0限流，成功P50/P95=290/692ms，总18.797秒。每小批8请求并发，前批完成后间隔2秒。命令如下。该结论仅覆盖同一开发机IP到线上服务的缓存并发，**不是分布式真实多人、全冷词或实体眼镜容量**。持久运行/发热/电量/设备网络仍未验证。

```bash
node tools/speech-load.mjs --endpoint https://os.modverify.cn/v1/speech --cases output/operations-0.8.0/public-cases.json --users 8 --requests 64 --concurrency 8 --burst --burst-interval-ms 2000 --output output/operations-0.8.0/load-public-burst.json
```
