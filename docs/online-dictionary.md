# 在线完整词典 · 服务0.5.0 / 眼镜正式包0.7.0

词典服务仍为0.5.0，完整数据及原有接口继续使用。当前眼镜正式包为 `dist/japanese-coach-0.7.0-online.aix`，Studio工程为 `dist/studio-online-0.7.0/`；正式构建不含百炼凭据，新增独立的服务器语音服务。见[0.7.0已核验音频服务](verified-speech-service.md)。本页保留最初词典部署记录，并说明与新语音服务的关系。

完整EDRDG JMdict快照部署在用户服务器，眼镜保留学习界面、少量词音片段、词典来源和查询缓存。**词典进程**不调用AI、不接收照片、不提供语音代理；图片识别继续使用AIUI宿主。0.7.0的语音由独立 `aiui-japanese-speech` 进程处理，经 `/v1/speech` 返回已通过自动核验的音频，未改动原词典接口。

## 入口与部署位置

- 服务信息：https://os.modverify.cn/
- 健康检查：https://os.modverify.cn/health
- 元数据：GET https://os.modverify.cn/v1/info
- 批量查询：POST https://os.modverify.cn/v1/lookup
- 服务器项目：`/opt/aiui-japanese-dictionary/releases/0.5.0`
- 独立服务：`aiui-japanese-dictionary.service`
- 内部监听：`127.0.0.1:18789`，Nginx仅为`os.modverify.cn`转发。
- 站点配置：`/www/server/panel/vhost/nginx/aiui-japanese-dictionary-os.conf`

0.7.0仅在本域名增加 `POST /v1/speech` 和 `GET /v1/speech/health` 两条路由，代理至独立语音进程 `127.0.0.1:18790`。原 `/health` 仍是词典健康检查；两项服务分别更新和回滚。语音发布目录通过只读 `assets/dictionary` 链接复用已有0.5.0完整词库，避免为语音缓存另建一份词典，详见[服务部署位置](verified-speech-service.md#当前07版部署)。

使用服务器已有Node.js 20.18.1和现有域名证书，没有安装Docker或替换系统运行环境。独立动态用户运行，内存上限512MiB、Node堆上限256MiB、CPU配额50%，设置开机启动和失败重启。证书续签的HTTP挑战路径继续指向原`/www/wwwroot/os.modverify.cn`。

部署前保存原Nginx配置SHA-256、26个运行服务的状态/主进程/启动时间及Nginx主进程。部署后比较：原32份配置无变化，原26个服务无变化，Nginx主进程不变。为加载新域名仅进行了平滑reload。服务器证据位于`/opt/aiui-japanese-dictionary/before.json`和`deployment-verification.json`。

## 全量与一致性

服务端包含218,927个词条、265,846条读音、253,818组释义、452,506个索引键。512个源分块全部按SHA-256验证；服务器复用客户端的词形、读音和词义限制处理，不使用常用词白名单。已知词、未整理词、多读音词和查不到的词使用同一流程。

客户端同一时段查询合并为一批（最多32项），一张照片的首轮通常只发一批。歧义需要同义名/读音查询或AI纠正名称时可能追加批次，不能承诺每张照片永远只有一次请求。服务端返回对应候选，不下发完整词库。

最近64项查询缓存24小时；宿主提供`wx`存储时跨打开保留，否则使用内存缓存。缓存隔离服务地址和数据版本，查询结果做结构检查；网络错误和格式错误不写入缓存。服务端更新版本后，新请求会刷新数据版本并清除旧内存缓存。

每批请求八秒超时。拍照取消、返回或隐藏时中断当前查询，晚到结果不会覆盖新照片。取消未创建的定时器在Ink可能报错，代码已显式检查句柄并通过实际预览验证。网络失败保留已完成卡片，失败项显示在线查词重试提示；不会伪装成无候选，也不因此请求AI虚构词典结果。缓存未命中的新词依赖联网。

## 构建与日常维护

```bash
npm test
npm run build:online
npm run dictionary:service:build
```

当前正式眼镜包：`dist/japanese-coach-0.7.0-online.aix`。Studio工程：`dist/studio-online-0.7.0/`。默认词典地址是上述HTTPS接口，其他域名可在构建时用 `DICTIONARY_ENDPOINT` 覆盖；语音地址可以用 `SPEECH_ENDPOINT` 覆盖。早期界面的“在线词典 · 0.5.0”字样已按用户要求删除，不应靠该字样确认新版安装。

原词典服务包：`dist/japanese-dictionary-service-0.5.0.tar.gz`。构建白名单仅包含词典服务、共享检索模块、完整词典、许可及声明，**不包含.env、语音密钥或AIX**。0.7.0的 `build:online` 正式眼镜包也不含百炼凭据；只有显式 `build:personal` 生成的 `-online-personal.aix` 会包含个人直连配置，不能公开分发。

更新词典：运行 `npm run dictionary:update`、验证并重新构建服务包，上传新版本到独立release目录，再仅切换/重启此词典服务。客户端可接受新数据版本；首次安装时展示的元数据是构建快照，联网成功后使用服务端信息。语音服务也需同步切换只读词库链接并重启自身，使核验采用同一候选版本；不要直接覆盖运行中的0.5.0文件。语音缓存键含词库版本，更新后按新身份准备，不误用旧版本缓存。

查看服务状态和日志：

```bash
systemctl status aiui-japanese-dictionary.service
journalctl -u aiui-japanese-dictionary.service -n 50 --no-pager
```

停用时只停用此服务，并将此项目的Nginx配置移出`*.conf`匹配范围；`nginx -t`通过后平滑reload。不得修改其他站点、已有业务服务或共享运行环境。

## 验证边界

本地自动测试覆盖批量、缓存、跨实例恢复、过期、取消、超时、异常响应、断网保留词卡、字典候选一致性。真实服务器HTTPS健康检查、完整词典查询、输入与路径限制已验证。官方Ink用预设图片识别结果连接真实线上词典，语音上游仍用测试响应；不代表实体眼镜拍照准确率、真实语音质量或网络速度。新包仍需在眼镜导入验证。

0.7.0部署单独增加语音服务；部署核对中其他27个原有服务的主进程和启动时间未变。正式语音HTTPS测试记录、瞬态失败及回滚边界见[语音服务说明](verified-speech-service.md)和[本轮验证记录](verification.md)。既有词典的历史开发机耗时不能用于承诺多人或眼镜端速度。

EDRDG数据沿用CC BY-SA 4.0与[官方许可](https://www.edrdg.org/edrdg/licence.html)，来源页和包内许可保留。完整词典不涵盖所有新词、品牌或专名；未收录词仍可走标注来源的AI补充。
