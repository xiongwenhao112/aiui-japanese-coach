# 合成场景评分与人工审阅

本流程用AI生成的场景做可重复回归测试。图片的主要物体及可接受背景由模型在实际像素上检查，且在识别评测前记录到manifest。它不是人工真值数据集，也不经过眼镜相机；图片识别结果、读音自动核验和实际日语听音质量是不同证据。

## 自动命名评分

```bash
node tools/synthetic-score.mjs --manifest evaluation/synthetic-scenes-v1/manifest.json --report output/synthetic-evaluation-0.8.0/final/report.json --output output/synthetic-evaluation-0.8.0/final/score.json
```

多个独立报告可重复传 `--report`，但重复run ID会拒绝，避免后来的好结果覆盖前一轮。manifest必须complete且全部计划场景已有报告才能默认输出；开发中需显式 `--allow-partial`，输出也保留 `complete:false`。每个pass独立统计，不能把同场景多轮当成不同真实照片。

命名只比较词卡中文与manifest事先的label/aliases，规范化仅NFKC、空白与字母大小写，不做模糊相似、不让识图模型自己提供的aliases证明自己正确。未命中保持pending；若两种预标注类别共享别名也保持pending。已匹配类别的第二张词卡、完全同名未知词的重复项都计duplicate。允许背景计可接受命名，但不提高主要目标召回。

输出包括主要物体匹配召回、预标注命名接受下界/上界、命名待审数量、重复与已复核判错数、词卡准备就绪率、流程耗时P50/P95。上界只是把所有pending暂按可接受计算；下界仅计当前已匹配项。它们均**相对于这份模型检查的标注**，不能称作真实世界准确率。主要目标未匹配也可能是待审同义词，不能直接叫漏检。词典status=matched只说明已有词条关系通过，并不证明图片判断、全部中文含义、日语自然度或发音正确。

## 独立视觉复核

初始manifest不因识别结果而修改。需要修订映射时，单独创建review JSON：

```json
{
  "schema": 1,
  "humanReviewed": false,
  "objectReviews": [
    {
      "runId": "scene-id-1",
      "cardIndex": 0,
      "cardKey": "复制score中该词卡fingerprint",
      "action": "background",
      "targetLabel": "盆栽",
      "source": "model-visual-inspection",
      "reviewer": "Codex visual inspection",
      "reason": "实际像素显示叶片和花盆；该词是事先允许背景盆栽的较具体名称。"
    }
  ]
}
```

`action`支持primary、background、additional-visible、incorrect、unresolved。primary/background必须指向现有标注，additional-visible为初始标注之外确实看见的物体，仍不增加主要目标分母/召回。每条复核须有原因、审核者、来源，并绑定run ID、卡片索引和中文/日文/读音fingerprint，过期数据拒绝。`--review`将复核融入新评分文件，不覆盖原报告。模型复核必须使用 `model-visual-inspection`，不得标为human-review。

## 本地审阅页

```bash
node tools/synthetic-review.mjs --score output/synthetic-evaluation-0.8.0/final/score.json --audio-report output/prewarm-0.8.0/report.json --audio-report output/prewarm-0.8.0/retry/report.json --output output/synthetic-review-0.8.0
node tools/serve-synthetic-review.mjs --directory output/synthetic-review-0.8.0 --port 8795
```

查看 `http://127.0.0.1:8795/`。页面对照图片、主要目标/允许背景、词卡五字段、各轮时长、就绪/失败、命名待审与人工听音待审。可筛选待审或失败卡片、切换场景/轮次。音频只使用已有成功预热文件，按候选身份、读音及词典版本完全一致才挂到对应卡片；未匹配文件不借用相似词音。底部保留完整预热列表，失败记录也展示。多个预热报告按词ID合并，后成功可替换先失败；后失败不会隐藏已有成功文件。

页面允许人工填写物体对应、日文写法、平假名、罗马音、词性、中文释义和发音听辨，填写审核人且确认实际检查后导出JSON到本机。没有自动判通过，没有上传接口，不会自动修线上词典；导出的review仍需人工复核才可进入产品规则。**页面刷新前必须导出，表单不会自动保存到服务器。**

导出目录仅复制本轮选中的图片、WAV、HTML和已过滤报告。静态服务只绑定127.0.0.1，路由只允许index/review-data与规定格式的assets文件，不发布整个项目；拒绝.env、目录浏览、POST、路径穿越和越界符号链接。页面CSP禁止联网提交；通过script-safe JSON和HTML转义显示不可信模型输出。

## 已执行检查

`node --test tests/synthetic-review.test.mjs`：7/7通过，覆盖保守命名映射、背景/重复、未知待审、自报别名无效、独立复核绑定、未齐场景/重复run拒绝、HTML注入隔离和静态文件越界隔离、预热历史保留与诊断音频隔离。

部分6图草稿的本地页面已经用Playwright检查1440×1100及390×844：场景切换、待审筛选、未确认人工审核禁止导出、手机无横向溢出、零外部请求。截图和记录在 `output/synthetic-review-ui-0.8.0/`。这是审阅工具验证，不代表全部10图最终评分；最终数据以独立final目录为准。


## 本轮完整结果（2026-10-21）

`output/synthetic-evaluation-0.8.0/final/report.json` 保存10图×2轮的真实线上模型/词典/词音流程，共200张词卡。`score-automatic.json` 是不添加复核的初始别名匹配：主要目标148/170，87.1%。逐张看实际图片后，独立 `model-review.json` 记录24条有原因的模型视觉判断，不改初始manifest，并绑定manifest digest和卡片fingerprint；复核后 `score.json` 主要目标159/170，93.5%，36项允许背景，5项保留待审。**93.5%是含模型同义词复核的主要目标匹配召回，不是人工准确率。**

5项待审为办公室闭合书册与纸质笔记本两轮、浴室无标签软管被称化妆水两轮、暗光折叠织物被称毛毯一轮。不能凭生成提示替代图像证据，也不为提高分数将不确定强判为对。所有词卡179/200准备就绪，89.5%；各轮完整流程（包含partial）的P50/P95为31.507/45.003秒。该数据表明仍有等待和失败，不代表体验已达到秒开或全词正确。

最终审阅页 `output/synthetic-review-0.8.0/index.html` 汇集20轮、40词两轮预热状态（第一轮28/40，重试38/40）、38份可播放的自动核验音频，以及单独隔离的11份原始诊断片段。添加诊断音频使用 `--diagnostic-report output/pronunciation-sample-0.8.0/report.json`；诊断片段不绑定到教学卡片，不被当作标准音。全部人工听辨状态保持待审。页面顶部已明确模型复核来源，待审项只显示待人工辨认，不把接受率上下界渲染成准确率。

最终页面测试和截图在 `output/synthetic-review-ui-0.8.0/final/`：1440×1100与390×844下无横向溢出，场景第二轮切换、待审筛选、WAV元数据、未经人工确认不得导出、零外部请求与零页面错误均通过。未将浏览器播放或自动ASR当成人工听音验收。
