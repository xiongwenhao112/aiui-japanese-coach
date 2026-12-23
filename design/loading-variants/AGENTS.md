# 加载动效选型预览

仅供日语学习助手的加载界面选型，使用官方 Ink 0.18.0。四种方案共享文案与进度布局；计数是明确标注的演示数据，没有相机、模型、词典或语音请求。没有凭据，没有修改正式 AIX。

动画用 Page 定时更新和受支持的 WXSS transition；onHide/onUnload 清理，onShow 安全恢复。遵守 aiui-dev skill 和单绿显示规范。预览键盘控制为演示专用，不应接入正式眼镜页面。

运行：在应用根目录执行 `node tools/loading-variants-preview.mjs`，打开 http://127.0.0.1:8793/ 。
