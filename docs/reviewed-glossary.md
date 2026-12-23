# 中文释义复用与纠错（0.8.0）

已确认词条可以复用开发者审核的中文释义。新增审核内容默认为空，未自动把模型答案或用户反馈升级为已审核内容。可显式迁移已有 `words.js` 整理词：当前生成25条唯一匹配，8条歧义/无精确匹配跳过。来源标为 `legacy-curated-import`，不冒充本次人工评测结果。

## 查询和版本

`POST /v1/lookup` 兼容原批量请求。响应增加 `glossaryVersion`（持久递增整数的字符串）；候选精确命中人工审核或既有整理迁移记录时增加（source 为 reviewed 或 legacy-curated-import）：

```json
{"reviewedChinese":{"text":"冰箱","source":"reviewed","version":"1"}}
```

身份键由 **词典 edition + entryId + sense + 完整 reading** 组成；不会把同字异读或另一词义合并。客户端仍先通过既有物体识别、词义选择流程确认候选，审核中文只覆盖最终选中候选的中文，不改变假名、词性、图片判断或发音。AI 补充词不使用审核覆盖。

词典服务支持 `{"queries":[]}`，只返回词典及释义版本。0.8.0 客户端复用内存/持久查询缓存前批量合并一次版本探测；版本改变即清空并重查。探测失败按联网失败处理，不回用可能已撤销的审核中文。存储 schema 升为 2，升级时淘汰旧版持久缓存。审核/撤销对**下一次查词**生效；已经打开的词卡不会被后台推送替换。新词典 edition 不自动沿用旧版按 sense 编号的审核记录，需重新检查。

## 眼镜反馈路径

1. 词卡双击返回拍照首页，保留最后选中词卡。
2. 首页上滑，确认进入原有来源页。
3. 上滑选择“反馈词卡：词名”，确认。
4. 上下选择“物品认错 / 中文释义不对 / 发音不对”，确认提交。
5. 显示“已收到反馈，审核后更新。”；确认或双击返回。

词卡页原有左右单步切卡、普通上下切词、长词上下滚动均保持。来源页仍保留版权及许可，不恢复此前删除的首页来源按钮/提示。

仅支持有精确词典身份的已匹配词卡。AI 补充或待核对卡会提示选择已匹配词条，不伪造候选 ID。提交失败可在反馈页重试；隐藏/离开取消等待，晚到回执不覆盖新页面。无照片、自由文字或用户身份采集。

公共接口：

```http
POST /v1/feedback
Content-Type: application/json
```

```json
{"candidateKey":"条目ID:读音序号:词义序号","reading":"れいぞうこ","edition":"2026-10-18","category":"meaning"}
```

category 仅允许 object / meaning / pronunciation。拒绝额外字段。服务端从完整词库按 ID 核对合法读音与词义；身份错误返回 422，edition 已变返回 409。成功返回 202 + `{id,status:"pending"}`。用户提交只入待审列表，绝不自动写入共享释义或改变词条。

## 持久存储和上线

在当前词典服务单元设置 `GLOSSARY_DIR=/var/lib/aiui-japanese-dictionary/glossary`（或现有服务用户有写权限的独立持久目录），保留词典原端口和域名。发布新的 `dictionary-service/{server,store,glossary,review}.mjs` 与既有依赖；完整词库可继续只读复用。无需模型凭据、外部数据库或对其他项目做修改。默认不设置 GLOSSARY_DIR 时原查询继续兼容，反馈不启用。

`glossary.json` 一个原子快照包含审核条目、版本、待审反馈及审核日志。写入时通过跨进程排他锁串行化，写临时文件 fsync 后原子 rename。读者只见完整旧版/新版；CLI 和服务可并行写。目录/文件权限默认 0700/0600，管理 CLI 需用同一服务用户运行，避免 root 创建后使服务失去读写权限。

撤销同时保存 tombstone，后续再次迁移不会复活被撤销释义；只有明确 approve 可以重新启用。相同词义、读音、类别的待审反馈合并计数；反馈最多 5000 项，队列满时拒绝新增，不挤掉待审内容。审核日志保留最近 10000 项。沿用词典接口按 IP 限流和活动请求上限。日志仅输出类别、耗时、状态，不记录照片、身份、词名或密钥。进程在写锁期间异常退出后，先确认锁中 PID 已不存在、没有写入者，再人工删除 `.write-lock`；不自动抢占仍存活的写入者。

## 迁移现有整理中文

```bash
node tools/build-legacy-glossary.mjs
node dictionary-service/import-legacy.mjs evaluation/legacy-curated-glossary.json /path/to/glossary
```

生成工具只读取原有 WORDS 中文，按 `reviewedMeanings` 和完整读音匹配候选，要求 entryId/sense/reading 唯一；不会选第一候选来消除歧义，也不调用模型生成新中文。seed 携带原 WORDS SHA256 和跳过原因。服务端导入工具重新核对当前词典 edition、candidateKey、reading 与完整英文 gloss；原子提交。25 条来源保留 `legacy-curated-import`。重复导入、已人工审核和已撤销记录均跳过，不能覆盖或复活。必须随发布保存 seed 以便追溯。

## 审核与撤销

命令只在服务器/开发机运行；没有公共管理 HTTP 接口。先查词取得当前 edition 和 candidate key，再由开发者核对词义。reviewer 和 reason 均必填。

```bash
node dictionary-service/review.mjs list --directory /path/to/glossary
node dictionary-service/review.mjs approve --directory /path/to/glossary \
  --key '准确候选key' --reading 'れいぞうこ' --edition '2026-10-18' \
  --chinese '冰箱' --reviewed-by '审核者' --reason '说明核对依据'
node dictionary-service/review.mjs revoke --directory /path/to/glossary \
  --key '准确候选key' --reading 'れいぞうこ' --edition '2026-10-18' \
  --reviewed-by '审核者' --reason '撤销原因'
```

处理对应反馈时可加 `--feedback-id UUID`，必须匹配同一身份且尚待审。不成立的反馈用 `dismiss` + 同样身份、reviewer、reason、feedback-id；旧词典版本的待审反馈也可 dismiss，不必伪装成新 edition。approve/revoke 递增版本，记录理由；dismiss 只结束反馈不修改词义。

物品认错需修识图/词义约束，发音问题需独立听音及音频处理，不能仅改中文释义就宣称问题解决。`approve` 的含义只限中文释义审核。反馈不上传图片，因此不能凭反馈次数断言具体照片上有误认；需在自有评测照片复现后修复。

日常备份完整 glossary.json。应用回滚时保留此目录；不要将旧版本代码目录内的空库覆盖线上库。需要撤回错误中文时优先 revoke，避免直接倒退 revision；恢复旧备份后必须提升 revision 并核对内容，防止同版本缓存重用。

## 已执行验证

- `tests/glossary.test.mjs`：显式审核/撤销、重启保留、词义/edition隔离、并发写、反馈聚合、接口身份/额外字段检查、候选中文覆盖、客户端持久缓存撤销、请求字段白名单。
- `tests/page.test.mjs`：来源页反馈键盘路径、失败词/AI 身份限制、回执不改词卡、隐藏后晚到回执抑制。
- `node tools/feedback-smoke.mjs`：官方 Ink，480×352 / 640×480；选择、失败重试、收到回执和返回；6 张截图、0 runtime errors。测试后端为离线夹具，不向线上提交虚构反馈，不属于眼镜真机验收。
- 输出 `output/feedback-ui-0.8.0/report.json` 与截图。眼镜上的触控/显示仍需真机确认。
