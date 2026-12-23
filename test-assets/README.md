# 桌面照片测试材料

`desk-photo.png` 于 2026-10-17 使用内置 imagegen 工具生成，原图保留在工具默认输出目录。本目录保存项目使用的副本。

最终生成提示词：

```text
Use case: photorealistic-natural
Asset type: Japanese vocabulary assistant photo test input.
Generate one natural realistic landscape photo, 3:2 aspect ratio, as if looking down at a light wooden desk through smart glasses in a home. Exactly five prominent everyday objects, each fully visible and spaced apart, roughly left to right: one closed plain blue hardcover book, one white ceramic mug with a handle, one red apple, one black smartphone lying face up with its screen off, and one small key ring with metal keys. Background is simple and unobtrusive with no extra objects. Soft daylight, realistic material textures and gentle shadows, candid ordinary photography. Enough separation to clearly identify every object. No text, labels, logos, watermarks, UI or people.
```

`desk-reviewed-objects.json` 由助手查看该图片后校对，用作离线接口响应夹具。不能将该 JSON 说成应用自动识别成功的证据。选取书、马克杯、苹果、手机和钥匙，忽略作为背景的桌面。

启动照片联调：

```bash
node tools/photo-fixture-preview.mjs test-assets/desk-photo.png
```

打开 http://127.0.0.1:8789/，点击「拍一张」，查看五张词卡并点选听音。该入口加载原版官方 Ink 运行时和已构建的应用，只在预览宿主提供测试照片与已校对响应。页面明确标注「离线联调」。正式 AIX 不包含照片、夹具或联调服务。

验证命令：

```bash
node tools/photo-fixture-smoke.mjs
```

报告校验实际图片请求中的字节与原始 PNG 的 SHA-256 一致，保存五张词卡截图和原地听音截图 `07-listening.png`。照片通过官方 Ink 静态资源导入为 Blob，在预览内代替相机返回值。这个测试证明图片导入、请求序列化、响应解析和界面路径能连起来；不证明实体相机、线上模型识别准确率或日语示范音已可用。

0.1.1 的测试宿主还会通过原生语音事件桥返回一段 PCM 提示音，以检查 `SpeechAudioPlayer` 的音频就绪、播放和结束反馈。该提示音不是日语示范音。眼镜包使用真实宿主接口，不包含这个测试后端。
