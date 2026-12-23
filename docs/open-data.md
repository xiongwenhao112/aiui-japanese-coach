# 开放数据

数据文件在 [GitHub Release · 开放数据 1.0.0](https://github.com/xiongwenhao112/aiui-japanese-coach/releases/tag/data-v1.0.0)。每个压缩包可以单独下载。仓库内另有随应用分发的词典分片、小型词音样本、评测夹具、客户端和服务端源码。

| 附件 | 内容 |
| --- | --- |
| `jmdict-source-2026-10-18.tar.gz` | 2026-10-18 版 JMdict 原始 `JMdict_e.gz`、项目清单和原许可 |
| `jmdict-zh-lexicon.tar.gz` | 中日学习词表、中文释义数据、词形补全中间版本和变更记录 |
| `qwen3-tts-index.tar.gz` | 平假名到语音路径的完整对应表，共 225,566 个读音 |
| `qwen3-tts-wav-0.tar.gz` 至 `qwen3-tts-wav-f.tar.gz` | Qwen3-TTS Flash（Cherry）合成 WAV，按文件名首个十六进制字符分为 16 包 |
| `tofugu-wanikani-native.tar.gz` | 5,805 条匹配项目词典的真人录音，以及词形、读音与路径索引 |
| `synthetic-evaluations.tar.gz` | 合成场景、标注、原始预测、目视复查、计时、提示词、词音样本及评测脚本 |
| `audio-evaluations.tar.gz` | 词音抽样、发音变体、时长和全文转写试验、常用词预热留样 |
| `qwen3-vl-2b-gguf.tar.gz`、`omdet-turbo-swin-tiny.tar.gz` | 评测中使用的 Qwen 与 OmDet 上游预训练权重，附来源和许可 |
| `ultralytics-yolo-evaluation-models.tar.gz` | 评测中使用的四份 Ultralytics 上游预训练权重，附来源、哈希和 AGPL-3.0 许可 |
| `SHA256SUMS`、`asset-manifest.json` | 各包的校验和、大小及条目数 |

## 下载与解压

可以直接在 Release 页面点击附件，也可以用 GitHub CLI 下载全套数据。

```bash
mkdir -p aiui-data
cd aiui-data
gh release download data-v1.0.0 \
  --repo xiongwenhao112/aiui-japanese-coach \
  --pattern '*.tar.gz' --pattern SHA256SUMS --pattern asset-manifest.json
shasum -a 256 -c SHA256SUMS
```

每个大包都可以用 `tar -xzf` 解压。将 16 份合成 WAV 与索引包解压到同一目录，可得到完整的 `wav/` 和 `INDEX.json`。其它包可解压到各自的目录。评测包保留 `docs/`、`evaluation/` 和 `output/` 的相对路径，需要复现时可提取到仓库副本。

## 数据来源与许可

- JMdict 原始数据来自 James William Breen 和 Electronic Dictionary Research and Development Group。原始词典及其中文词表改编按 CC BY-SA 4.0 分发。 [EDRDG 许可](https://www.edrdg.org/edrdg/licence.html)
- 真人录音由 Tofugu 和 WaniKani 提供。项目将匹配词典的录音转为 16 kHz PCM WAV，保留单声道或双声道，并按 CC BY-SA 4.0 分发。 [录音原始项目](https://github.com/tofugu/japanese-vocabulary-pronunciation-audio)
- 合成词音来自百炼 API，采用 Qwen3-TTS Flash（Cherry）。模型生成的词音和中文释义各有来源标识。项目对其有权许可的数据贡献采用 CC BY-SA 4.0，随包项目代码采用 Apache 2.0。 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) · [百炼服务协议](https://terms.alicdn.com/legal-agreement/terms/common_platform_service/20230728213935489/20230728213935489.html)
- 预训练模型保留原许可。Qwen 和 OmDet 的权重按 Apache 2.0 分发，Ultralytics 权重按 AGPL-3.0 分发。MobileCLIP2 使用 Apple 模型研究许可，可从 Ultralytics 下载原始文件。 [Qwen](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF) · [OmDet](https://huggingface.co/omlab/omdet-turbo-swin-tiny-hf) · [Ultralytics](https://github.com/ultralytics/assets/releases/tag/v8.4.0) · [MobileCLIP2 下载](https://github.com/ultralytics/assets/releases/download/v8.4.0/mobileclip2_b.ts) · [Apple 模型许可](https://github.com/apple-aiml-research/ml-mobileclip/blob/main/LICENSE_MODELS)

评测记录使用合成场景或受控输入，模型目视复查与自动转写均按原记录标注。项目识图调用 AIUI 宿主配置的模型，发布的权重用于独立基准评测。原始设备实拍、私有部署日志、凭据和个人联调包保留在本地。
